import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type FormEvent, type MouseEvent as ReactMouseEvent } from 'react'
import type * as sdk from 'matrix-js-sdk'
import { ArrowLeft, Bell, BellOff, CalendarClock, CheckSquare, Clock, Copy, Eye, EyeOff, File, FileText, ImagePlus, Info, LockKeyhole, LogOut, Inbox, MessageCircle, MessageSquareReply, MoreVertical, Palette, Pencil, Plus, RotateCcw, Search, Send, ShieldCheck, Smartphone, Smile, Trash2, UserRound, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import type { ChatMessage, MatrixSession, PersistedPendingMessage } from './matrixChat'
import {
  createTransactionId,
  isRetryableSendError,
  loadPendingOutboxMessages,
  removePendingOutboxMessage,
  sanitizeSendErrorMessage,
  savePendingOutboxMessage,
} from './pendingOutbox'
import { clearInsecureLanTestMode, enableInsecureLanTestMode, isInsecureLanTestModeEnabled, isInsecureLanTestModeSupported, isPrivateLanHost, isSecureOrTestContext } from './transportSecurity'
import { loadScheduledMessages, removeScheduledMessage, saveScheduledMessage, type ScheduledMessage } from './scheduledMessages'
import { GlassButton } from './components/liquid-glass/glass-button'
import { GlassLayer, type GlassOptics } from './components/liquid-glass/glass-layer'
import { GlassPopover, GlassPopoverClose, GlassPopoverContent, GlassPopoverDescription, GlassPopoverTitle, GlassPopoverTrigger } from './components/liquid-glass/glass-popover'
import { DeviceVerificationDialog } from './components/DeviceVerificationDialog'
import { OverflowMenu } from './components/OverflowMenu'
import { DynamicLoadingScreen } from './components/DynamicLoadingScreen'
import { LoadingScreenStudio } from './components/LoadingScreenStudio'
import { useLoadingScreenTheme } from './components/LoadingScreenThemeContext'
import { AppThemeStudio } from './components/AppThemeStudio'
import { advanceStartupStage, type StartupStage } from './loadingScreenThemes'
import { EncryptionRecoveryModal } from './components/EncryptionRecoveryModal'
import { VerificationPhase } from 'matrix-js-sdk/lib/crypto-api/verification.js'
import { MatrixVerificationService, type MatrixVerificationSnapshot } from './matrixVerification'
import { MatrixSecuritySetup, type SecuritySetupPrompts, type SecuritySetupStatus } from './matrixSecuritySetup'
import { clearSecretStorageKeyStore, getSecretStorageKeyStore } from './matrixSecretStorage'
import { MatrixKeyBackupService, labelForKeyBackupState, type KeyBackupSnapshot, type RecoveryProgress } from './matrixKeyBackup'
import { inferDevicePlatformLabel } from './matrixDevices'
import { MatrixSecuritySetupDialog } from './components/MatrixSecuritySetupDialog'
import { loadInitialSession, sessionCoordinationKey, type TabLeadershipRole } from './tabCoordinator'
import {
  buildNotificationTag,
  classifyMatrixNotificationEvent,
  computeRoomUnreadCount,
  dispatchOsNotification,
  formatTypingSummary,
  formatUnreadBadge,
  isEmojiOnlyText,
  isEventAlreadyRead,
  isRoomActivelyFocused,
  isRoomMuted,
  loadNotificationPreferences,
  NotificationDeduplicator,
  notificationDedupeStorageKey,
  playNotificationChime,
  pruneExpiredTypers,
  saveNotificationPreferences,
  shouldNotifyForTimelineEvent,
  toggleRoomMuted,
  TYPING_DEBOUNCE_MS,
  TYPING_IDLE_STOP_MS,
  upsertTypingParticipant,
  type NotificationPreferences,
  type TypingParticipant,
} from './matrixNotifications'
import { handleComposerKeyDown } from './composerInput'
import { AnchoredEmojiPicker } from './components/AnchoredEmojiPicker'
import { ImageViewerModal, type ViewerImageItem } from './components/ImageViewerModal'
import { NotificationSettingsSection } from './components/NotificationSettingsSection'
import { InstallAppSection } from './components/InstallAppSection'
import { PwaUpdateNotice } from './components/PwaUpdateNotice'
import {
  createPwaUpdateController,
  type PwaUpdateController,
  type PwaUpdateState,
} from './pwaUpdate'
import {
  DeviceLockSettingsSection,
  DeviceLockSetupModal,
  DeviceUnlockScreen,
  LeaveDeviceModal,
} from './components/DeviceLockUI'
import {
  autoLockTimeoutToMs,
  clearDeviceLockRecord,
  configureDeviceLock,
  createDeviceLockChannel,
  deviceLockAccountKey,
  deviceLockStorageKey,
  loadDeviceLockRecord,
  setDeviceLockState,
  updateDeviceLockTimeout,
  verifyAndUnlockDeviceLock,
  type AutoLockTimeoutOption,
  type DeviceLockRecord,
} from './deviceLock'
import { extractClipboardImageFiles, readImageDimensions, revokePendingPastedImages, type PendingPastedImage } from './clipboardImagePaste'
import {
  awaitServiceWorkerRegistration,
  DEFAULT_PUSH_APP_ID,
  DEFAULT_SW_READY_TIMEOUT_MS,
  formatServiceWorkerError,
  isLocalOnlyOrigin,
  loadPushGatewayConfig,
  loadStoredWebPushMeta,
  registerDeviceWebPush,
  unregisterDeviceWebPush,
  unregisterPushersForRevokedDevice,
  type PushGatewayConfig,
  type PushSubscriptionStatus,
  type ServiceWorkerReadinessResult,
} from './webPush'
import { InvitationsView } from './components/InvitationsView'
import {
  acceptMatrixInvitation,
  deleteMatrixInvitation,
  derivePendingInvitations,
  isEmptyRoomEligibleForRemoval,
  rejectMatrixInvitation,
  removeEmptyMatrixRoom,
  type DismissedInvitation,
  type InvitationListItem,
} from './matrixInvitations'
import './device-verification.css'

const EmojiPicker = lazy(() => import('emoji-picker-react'))

type Contact = { user_id: string; display_name?: string }
const colors = ['rose', 'green', 'violet', 'blue', 'amber']
const defaultQuickReactionEmojis = ['👍', '❤️', '😂', '😮', '😢', '🙏']
const EMOJI_BUTTON_GLASS_OPTICS: GlassOptics = {
  tintColor: '#121216',
  borderColor: '#f5c451',
  borderAlpha: 0.24,
  saturation: 1.4,
  refraction: 1.0,
  fresnel: 1.0,
  caustic: 0.6,
  dark: {
    tint: 0.55,
    tintColor: '#121216',
    borderColor: '#f5c451',
    borderAlpha: 0.28,
  },
}
const initials = (value: string) => value.split(/[\s:@]/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('') || '?'
const humanError = (error: unknown) => error instanceof Error ? error.message : 'SA Chat could not complete that request.'
function savedEmojiPreference(key: string, fallback: string[]) {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null')
    return Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string').slice(0, 16) : fallback
  } catch { return fallback }
}
function savedSession(): MatrixSession | null {
  return loadInitialSession() as MatrixSession | null
}
function localDateTimeValue(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function Avatar({ name, small = false }: { name: string; small?: boolean }) {
  const color = colors[(name.charCodeAt(1) || 0) % colors.length]
  return <div className={`avatar avatar-${color} ${small ? 'avatar-small' : ''}`}>{initials(name)}</div>
}
function roomTitle(room: sdk.Room, me: string) {
  const members = typeof room.getMembers === 'function' ? room.getMembers() : room.getJoinedMembers()
  const peer = members.find(
    (item) => item.userId !== me && (item.membership === 'join' || item.membership === 'invite'),
  )
  if (peer) return peer.name || peer.userId
  if (room.name && room.name !== 'Empty Room') return room.name
  return 'Direct conversation'
}

function messageAuthorLabel(room: sdk.Room, senderId: string, me: string) {
  if (!senderId) return roomTitle(room, me)
  if (senderId === me) return 'You'
  const member = typeof room.getMember === 'function' ? room.getMember(senderId) : undefined
  return member?.name || member?.userId || roomTitle(room, me)
}

export default function App() {
  const [session, setSession] = useState<MatrixSession | null>(() => savedSession())
  const [client, setClient] = useState<sdk.MatrixClient | null>(null)
  const [rooms, setRooms] = useState<sdk.Room[]>([])
  const [activeId, setActiveId] = useState('')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [syncStatus, setSyncStatus] = useState<'starting' | 'connected' | 'offline'>('starting')
  const [syncError, setSyncError] = useState('')
  const [typingParticipants, setTypingParticipants] = useState<TypingParticipant[]>([])
  const [unreadByRoom, setUnreadByRoom] = useState<Record<string, number>>({})
  const [notificationPrefs, setNotificationPrefs] = useState<NotificationPreferences>(() => loadNotificationPreferences(savedSession()?.userId))
  const [browserNotificationPermission, setBrowserNotificationPermission] = useState<NotificationPermission | 'unsupported'>(() => (
    typeof window !== 'undefined' && typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  ))
  const [showNotificationSettings, setShowNotificationSettings] = useState(false)
  const [pushGatewayConfig, setPushGatewayConfig] = useState<PushGatewayConfig>({
    enabled: false,
    appId: DEFAULT_PUSH_APP_ID,
    vapidPublicKey: '',
    gatewayNotifyUrl: '',
    source: 'none',
  })
  const [pushStatus, setPushStatus] = useState<PushSubscriptionStatus>('not_subscribed')
  const [pushDetail, setPushDetail] = useState('')
  const [pushBusy, setPushBusy] = useState(false)
  const [pwaUpdateState, setPwaUpdateState] = useState<PwaUpdateState>({
    status: 'idle',
    hasWaitingWorker: false,
    isUpdating: false,
    errorMessage: '',
  })
  const pwaUpdateControllerRef = useRef<PwaUpdateController | null>(null)
  const [deviceLockRecord, setDeviceLockRecord] = useState<DeviceLockRecord | null>(() => {
    const initial = savedSession()
    return initial ? loadDeviceLockRecord(initial.homeserver, initial.userId) : null
  })
  const [tabDeviceLocked, setTabDeviceLocked] = useState<boolean>(() => {
    const initial = savedSession()
    if (!initial) return false
    try {
      if (sessionStorage.getItem(`sa-chat.tab-locked.${deviceLockAccountKey(initial.homeserver, initial.userId)}`) === '1') return true
    } catch {}
    const rec = loadDeviceLockRecord(initial.homeserver, initial.userId)
    return Boolean(rec?.enabled && rec.locked)
  })
  const [deviceLockBusy, setDeviceLockBusy] = useState(false)
  const [deviceLockError, setDeviceLockError] = useState('')
  const [showLockSetupModal, setShowLockSetupModal] = useState(false)
  const [lockSetupMode, setLockSetupMode] = useState<'enable' | 'change'>('enable')
  const [lockAfterSetupSave, setLockAfterSetupSave] = useState(false)
  const [showLeaveDeviceModal, setShowLeaveDeviceModal] = useState(false)
  const lockTabIdRef = useRef<string>(`tab-${Math.random().toString(36).slice(2, 10)}`)
  const lockChannelRef = useRef<{ post: (msg: { type: 'lock' | 'unlock' | 'activity' | 'config-updated'; accountKey: string; fromTabId: string; lockedAt?: number; unlockedAt?: number; at?: number; updatedAt?: number }) => void; close: () => void } | null>(null)
  const lastActivityRef = useRef<number>(Date.now())
  const { themeId: loadingThemeId } = useLoadingScreenTheme()
  const [cryptoReady, setCryptoReady] = useState(false)
  const [authReady, setAuthReady] = useState(false)
  const [startupStage, setStartupStage] = useState<StartupStage>('initializing')
  const [startupError, setStartupError] = useState('')
  const [startupRetryToken, setStartupRetryToken] = useState(0)
  const [showLoadingScreenStudio, setShowLoadingScreenStudio] = useState(false)
  const [showAppThemeStudio, setShowAppThemeStudio] = useState(false)
  const [showNewChat, setShowNewChat] = useState(false)
  const [showAccount, setShowAccount] = useState(false)
  const [showVerificationDialog, setShowVerificationDialog] = useState(false)
  const [showSecuritySetup, setShowSecuritySetup] = useState(false)
  const [verificationBusy, setVerificationBusy] = useState(false)
  const [verificationActionError, setVerificationActionError] = useState<string | null>(null)
  const [securitySetupBusy, setSecuritySetupBusy] = useState(false)
  const [securitySetupStatus, setSecuritySetupStatus] = useState<SecuritySetupStatus | null>(null)
  const [tabRole, setTabRole] = useState<TabLeadershipRole>('leader')
  const [verificationSnapshot, setVerificationSnapshot] = useState<MatrixVerificationSnapshot>(() => ({
    flows: [], users: [], crossSigningReady: null, secretStorageReady: null, identityExists: null,
    secureTransport: typeof window !== 'undefined' && window.isSecureContext,
  }))
  const [verificationInitialTab, setVerificationInitialTab] = useState<'requests' | 'contact' | 'devices' | undefined>(undefined)
  const [selectedVerificationContactId, setSelectedVerificationContactId] = useState<string | null>(null)
  const [showKeyRecovery, setShowKeyRecovery] = useState(false)
  const [recoveryModalTab, setRecoveryModalTab] = useState<'recovery_key' | 'passphrase' | 'file'>('recovery_key')
  const [backupSnapshot, setBackupSnapshot] = useState<KeyBackupSnapshot | null>(null)
  const [recoveryProgress, setRecoveryProgress] = useState<RecoveryProgress>({ active: false, stage: 'idle' })
  const [confirmDeleteChat, setConfirmDeleteChat] = useState(false)
  const [selectingMessages, setSelectingMessages] = useState(false)
  const [selectedMessages, setSelectedMessages] = useState<string[]>([])
  const [editingMessage, setEditingMessage] = useState<ChatMessage | null>(null)
  const [replyingTo, setReplyingTo] = useState<ChatMessage | null>(null)
  const [chatSearch, setChatSearch] = useState('')
  const [showChatSearch, setShowChatSearch] = useState(false)
  const [showEmojiPicker, setShowEmojiPicker] = useState(false)
  const [showScheduleDialog, setShowScheduleDialog] = useState(false)
  const [scheduleAt, setScheduleAt] = useState(() => localDateTimeValue(new Date(Date.now() + 5 * 60_000)))
  const [scheduledMessages, setScheduledMessages] = useState<ScheduledMessage[]>([])
  const [quickReactionEmojis, setQuickReactionEmojis] = useState(() => savedEmojiPreference('sa-chat.quick-reaction-emojis', defaultQuickReactionEmojis))
  const [recentReactionEmojis, setRecentReactionEmojis] = useState(() => savedEmojiPreference('sa-chat.recent-reaction-emojis', []))
  const [reactionEditSlot, setReactionEditSlot] = useState<number | null>(null)
  const [reactionSearch, setReactionSearch] = useState('')
  const [typingEnabled, setTypingEnabled] = useState(() => localStorage.getItem('sa-chat.typing-enabled') !== 'false')
  const [sendOnEnter, setSendOnEnter] = useState(() => localStorage.getItem('sa-chat.send-on-enter') !== 'false')
  const [readReceiptsEnabled, setReadReceiptsEnabled] = useState(() => localStorage.getItem('sa-chat.read-receipts') !== 'false')
  const [mobileView, setMobileView] = useState<'chats' | 'chat'>('chats')
  const [activeSection, setActiveSection] = useState<'chats' | 'invitations'>('chats')
  const [invitationBusyRoomId, setInvitationBusyRoomId] = useState<string | null>(null)
  const [invitationError, setInvitationError] = useState('')
  const [dismissedInvitations, setDismissedInvitations] = useState<DismissedInvitation[]>([])
  const [roomMenuRoomId, setRoomMenuRoomId] = useState<string | null>(null)
  const [emptyRoomToRemove, setEmptyRoomToRemove] = useState<sdk.Room | null>(null)
  const [emptyRoomRemoveBusy, setEmptyRoomRemoveBusy] = useState(false)
  const [emptyRoomRemoveError, setEmptyRoomRemoveError] = useState('')
  const emojiToggleRef = useRef<HTMLButtonElement | null>(null)
  const [query, setQuery] = useState('')
  const [foundUsers, setFoundUsers] = useState<Contact[]>([])
  const [dialogError, setDialogError] = useState('')
  const [insecureTestMode, setInsecureTestMode] = useState(() => isInsecureLanTestModeEnabled())
  const [toast, setToast] = useState('')
  const [busy, setBusy] = useState(false)
  const [sending, setSending] = useState(false)
  const [uploadStatus, setUploadStatus] = useState('')
  const [uploadingTxnId, setUploadingTxnId] = useState<string | null>(null)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [draft, setDraft] = useState('')
  const [compactComposer, setCompactComposer] = useState(() => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 350px)').matches : false))
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(max-width: 350px)')
    const onChange = (event: MediaQueryListEvent) => setCompactComposer(event.matches)
    setCompactComposer(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  const [filter, setFilter] = useState('')
  const [outboxItems, setOutboxItems] = useState<PersistedPendingMessage[]>([])
  const [downloads, setDownloads] = useState<Record<string, string>>({})
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({})
  const [downloadErrors, setDownloadErrors] = useState<Record<string, string>>({})
  const [pendingImages, setPendingImages] = useState<PendingPastedImage[]>([])
  const pendingImagesRef = useRef<PendingPastedImage[]>([])
  pendingImagesRef.current = pendingImages
  const [viewerImageId, setViewerImageId] = useState<string | null>(null)
  const autoDecryptAttemptedRef = useRef(new Set<string>())
  const [keyPassphrase, setKeyPassphrase] = useState('')
  const [keyRecoveryStatus, setKeyRecoveryStatus] = useState('')
  const downloadUrls = useRef(new Set<string>())
  const downloadAbortControllers = useRef(new Map<string, AbortController>())
  const socketClient = useRef<sdk.MatrixClient | null>(null)
  const refreshSessionFnRef = useRef<(() => Promise<MatrixSession | null>) | null>(null)
  const outboxRef = useRef<PersistedPendingMessage[]>([])
  outboxRef.current = outboxItems
  const syncStatusRef = useRef<'starting' | 'connected' | 'offline'>(syncStatus)
  syncStatusRef.current = syncStatus
  const failedFilesRef = useRef(new Map<string, File>())
  const flushingOutboxRef = useRef(false)
  const lastReadReceiptSentRef = useRef(new Map<string, string>())
  const verificationServiceRef = useRef<MatrixVerificationService | null>(null)
  const securitySetupRef = useRef<MatrixSecuritySetup | null>(null)
  const keyBackupServiceRef = useRef<MatrixKeyBackupService | null>(null)
  const coordinatorRef = useRef<import('./tabCoordinator').MatrixTabCoordinator | null>(null)
  const sessionRef = useRef<MatrixSession | null>(session)
  sessionRef.current = session
  const loggingOutRef = useRef(false)
  const loggedOutClientsRef = useRef(new WeakSet<sdk.MatrixClient>())
  const authSubmittingRef = useRef(false)
  const autoOpenedIncomingRequests = useRef(new Set<string>())
  const activeRoomRef = useRef('')
  const tabRoleRef = useRef<TabLeadershipRole>(tabRole)
  tabRoleRef.current = tabRole
  const notificationPrefsRef = useRef<NotificationPreferences>(notificationPrefs)
  notificationPrefsRef.current = notificationPrefs
  const pushGatewayConfigRef = useRef<PushGatewayConfig>(pushGatewayConfig)
  pushGatewayConfigRef.current = pushGatewayConfig
  const swRegistrationRef = useRef<ServiceWorkerRegistration | null>(null)
  const swRegistrationErrorRef = useRef<string | null>(null)
  const pushToggleInFlightRef = useRef(false)
  const pendingOpenRoomRef = useRef<string | null>(null)
  const openRoomRef = useRef<((room: sdk.Room) => Promise<void>) | null>(null)
  const roomsRef = useRef<sdk.Room[]>(rooms)
  roomsRef.current = rooms
  const pushSyncedKeyRef = useRef('')
  const typingByRoomRef = useRef(new Map<string, TypingParticipant[]>())
  const notificationDedupeRef = useRef(new NotificationDeduplicator(
    typeof session?.userId === 'string' && session.userId
      ? { storageKey: notificationDedupeStorageKey(session.userId) }
      : {},
  ))
  const historicalEventIdsRef = useRef(new Set<string>())
  const initialSyncDoneRef = useRef(false)
  const focusComposerAfterSend = useRef(false)
  const timelineRef = useRef<HTMLDivElement>(null)
  const autoScrollTimeline = useRef(true)
  const lastTimelineRoom = useRef('')
  const preserveTimelinePosition = useRef<{ top: number; height: number } | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const keyImportInput = useRef<HTMLInputElement>(null)
  const typingTimeout = useRef<number | undefined>(undefined)
  const lastTypingSentAt = useRef(0)
  const typingEnabledRef = useRef(typingEnabled)
  const readReceiptsEnabledRef = useRef(readReceiptsEnabled)
  const scheduledInFlight = useRef(new Set<string>())
  const scheduledFailureNotified = useRef(new Set<string>())
  const draftInput = useRef<HTMLTextAreaElement>(null)
  const active = rooms.find((room) => room.roomId === activeId) ?? null
  const peerUserId = active?.getJoinedMembers().find((member) => member.userId !== session?.userId)?.userId
  const sessionScopeKey = session ? sessionCoordinationKey(session) : ''
  const pendingIncomingVerificationCount = verificationSnapshot.flows.filter((flow) => (
    flow.direction === 'incoming'
    && !flow.completed
    && flow.phase !== VerificationPhase.Done
    && flow.phase !== VerificationPhase.Cancelled
    && flow.timeoutMs !== 0
  )).length
  const activeVerificationCount = verificationSnapshot.flows.filter((flow) => (
    !flow.completed
    && flow.phase !== VerificationPhase.Done
    && flow.phase !== VerificationPhase.Cancelled
    && flow.timeoutMs !== 0
  )).length

  function resetWorkspace() {
    if (socketClient.current) clearSecretStorageKeyStore(socketClient.current)
    if (client) clearSecretStorageKeyStore(client)
    verificationServiceRef.current?.dispose()
    verificationServiceRef.current = null
    autoOpenedIncomingRequests.current.clear()
    keyBackupServiceRef.current?.dispose()
    keyBackupServiceRef.current = null
    securitySetupRef.current = null
    refreshSessionFnRef.current = null
    activeRoomRef.current = ''
    downloadAbortControllers.current.forEach((controller) => controller.abort())
    downloadAbortControllers.current.clear()
    downloadUrls.current.forEach((url) => URL.revokeObjectURL(url))
    downloadUrls.current.clear()
    failedFilesRef.current.clear()
    lastReadReceiptSentRef.current.clear()
    outboxRef.current = []
    setOutboxItems([])
    setActiveSection('chats')
    setInvitationBusyRoomId(null)
    setInvitationError('')
    setDismissedInvitations([])
    setRoomMenuRoomId(null)
    setEmptyRoomToRemove(null)
    setEmptyRoomRemoveBusy(false)
    setEmptyRoomRemoveError('')
    setUploadingTxnId(null)
    setUploadStatus('')
    setDownloadingIds({})
    setDownloadErrors({})
    revokePendingPastedImages(pendingImagesRef.current)
    pendingImagesRef.current = []
    setPendingImages([])
    setViewerImageId(null)
    autoDecryptAttemptedRef.current.clear()
    setDownloads({}); setClient(null); setRooms([]); setActiveId(''); setMessages([])
    setCryptoReady(false); setSyncError(''); setMobileView('chats'); setEditingMessage(null); setDraft(''); setSelectedMessages([]); setSelectingMessages(false)
    setVerificationSnapshot({ flows: [], users: [], crossSigningReady: null, secretStorageReady: null, identityExists: null, secureTransport: typeof window !== 'undefined' && window.isSecureContext })
    setShowVerificationDialog(false)
    setVerificationInitialTab(undefined)
    setSelectedVerificationContactId(null)
    setShowSecuritySetup(false); setSecuritySetupStatus(null)
    setShowAccount(false); setShowKeyRecovery(false); setShowNewChat(false)
    setReplyingTo(null); setConfirmDeleteChat(false); setFilter(''); setToast('')
    typingByRoomRef.current.clear()
    setTypingParticipants([])
    setUnreadByRoom({})
    notificationDedupeRef.current.clear()
    historicalEventIdsRef.current.clear()
    pushSyncedKeyRef.current = ''
    setShowNotificationSettings(false)
    setPushStatus(pushGatewayConfigRef.current.enabled ? 'not_subscribed' : 'gateway_unconfigured')
    setPushDetail('')
    initialSyncDoneRef.current = false
    setBackupSnapshot(null)
    setRecoveryProgress({ active: false, stage: 'idle' })
  }

  useEffect(() => () => {
    downloadAbortControllers.current.forEach((controller) => controller.abort())
    downloadAbortControllers.current.clear()
    downloadUrls.current.forEach((url) => URL.revokeObjectURL(url))
    revokePendingPastedImages(pendingImagesRef.current)
  }, [])

  useEffect(() => {
    if (pendingImagesRef.current.length > 0) {
      revokePendingPastedImages(pendingImagesRef.current)
      setPendingImages([])
    }
    setViewerImageId(null)
  }, [activeId])

  useEffect(() => {
    if (!client || !session || !window.crypto?.subtle) return
    for (const message of messages) {
      if (
        message.kind === 'm.image'
        && message.attachment
        && !downloads[message.id]
        && !downloadingIds[message.id]
        && !downloadErrors[message.id]
        && !autoDecryptAttemptedRef.current.has(message.id)
      ) {
        autoDecryptAttemptedRef.current.add(message.id)
        void decryptAttachmentToCache(message, { autoDownload: false, silentError: true })
      }
    }
  }, [client, downloadErrors, downloadingIds, downloads, messages, session])

  useEffect(() => {
    typingEnabledRef.current = typingEnabled
    localStorage.setItem('sa-chat.typing-enabled', String(typingEnabled))
    if (!typingEnabled) stopTyping()
  }, [typingEnabled])

  useEffect(() => { localStorage.setItem('sa-chat.send-on-enter', String(sendOnEnter)) }, [sendOnEnter])
  useEffect(() => { readReceiptsEnabledRef.current = readReceiptsEnabled; localStorage.setItem('sa-chat.read-receipts', String(readReceiptsEnabled)) }, [readReceiptsEnabled])
  useEffect(() => { localStorage.setItem('sa-chat.quick-reaction-emojis', JSON.stringify(quickReactionEmojis)) }, [quickReactionEmojis])
  useEffect(() => { localStorage.setItem('sa-chat.recent-reaction-emojis', JSON.stringify(recentReactionEmojis)) }, [recentReactionEmojis])

  useEffect(() => {
    setNotificationPrefs(loadNotificationPreferences(session?.userId))
    notificationDedupeRef.current = new NotificationDeduplicator(
      session?.userId ? { storageKey: notificationDedupeStorageKey(session.userId) } : {},
    )
    historicalEventIdsRef.current.clear()
  }, [session?.userId])

  const updateNotificationPrefs = useCallback((updater: (prev: NotificationPreferences) => NotificationPreferences) => {
    setNotificationPrefs((prev) => {
      const next = updater(prev)
      saveNotificationPreferences(sessionRef.current?.userId, next)
      return next
    })
  }, [])

  const resolveActiveSwRegistration = useCallback(async (timeoutMs = DEFAULT_SW_READY_TIMEOUT_MS): Promise<ServiceWorkerReadinessResult> => {
    const result = await awaitServiceWorkerRegistration({
      serviceWorker: typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null,
      cachedRegistration: swRegistrationRef.current,
      registrationError: swRegistrationErrorRef.current,
      timeoutMs,
    })
    if (result.ok) {
      swRegistrationRef.current = result.registration
      swRegistrationErrorRef.current = null
    }
    return result
  }, [])

  const postToServiceWorker = useCallback(async (message: Record<string, unknown>) => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    if (swRegistrationErrorRef.current) return
    try {
      const readiness = await resolveActiveSwRegistration()
      if (!readiness.ok) return
      const worker = readiness.registration.active ?? navigator.serviceWorker.controller
      worker?.postMessage(message)
    } catch {
      // Ignore unavailable service worker runtime
    }
  }, [resolveActiveSwRegistration])

  const syncServiceWorkerPrefs = useCallback((prefs: NotificationPreferences, userId?: string | null) => {
    void postToServiceWorker({
      type: 'SA_CHAT_SYNC_PREFS',
      prefs: {
        userId: userId ?? null,
        osEnabled: prefs.desktopEnabled,
        backgroundPushEnabled: prefs.backgroundPushEnabled,
        showMessagePreview: prefs.showMessagePreview,
        mutedRoomIds: prefs.mutedRoomIds,
      },
    })
  }, [postToServiceWorker])

  const getActiveSwRegistration = useCallback(async (): Promise<ServiceWorkerRegistration | null> => {
    const readiness = await resolveActiveSwRegistration()
    return readiness.ok ? readiness.registration : null
  }, [resolveActiveSwRegistration])

  useEffect(() => {
    syncServiceWorkerPrefs(notificationPrefs, session?.userId)
  }, [notificationPrefs, session?.userId, syncServiceWorkerPrefs])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    const openRoomParam = params.get('openRoom')
    if (openRoomParam) {
      pendingOpenRoomRef.current = openRoomParam
      params.delete('openRoom')
      const nextSearch = params.toString()
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`
      window.history.replaceState(null, '', nextUrl)
    }

    void loadPushGatewayConfig().then((cfg) => {
      setPushGatewayConfig(cfg)
      pushGatewayConfigRef.current = cfg
      if (!cfg.enabled) {
        setPushStatus('gateway_unconfigured')
      }
    })

    if (!('serviceWorker' in navigator)) {
      swRegistrationErrorRef.current = 'Service Workers are not supported in this browser.'
      return
    }
    let cancelled = false
    let unsubscribeUpdate: (() => void) | null = null
    void navigator.serviceWorker.register('/sw.js', { scope: '/' })
      .then((reg) => {
        if (cancelled) return
        swRegistrationRef.current = reg
        swRegistrationErrorRef.current = null
        syncServiceWorkerPrefs(notificationPrefsRef.current, sessionRef.current?.userId)
        pwaUpdateControllerRef.current?.dispose()
        const updateController = createPwaUpdateController({ registration: reg })
        pwaUpdateControllerRef.current = updateController
        setPwaUpdateState(updateController.getState())
        unsubscribeUpdate = updateController.subscribe((next) => {
          if (!cancelled) setPwaUpdateState(next)
        })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        const formatted = formatServiceWorkerError(error)
        const detail = `Service Worker registration failed (${formatted}). Verify this origin uses a trusted HTTPS certificate.`
        swRegistrationRef.current = null
        swRegistrationErrorRef.current = detail
        setPushStatus('error')
        setPushDetail(detail)
        console.warn('[SA Chat] Service Worker registration failed:', formatted)
      })

    const onSwMessage = (event: MessageEvent) => {
      const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : null
      if (!data || typeof data.type !== 'string') return
      if (data.type === 'SA_CHAT_OPEN_CONVERSATION') {
        const roomId = typeof data.roomId === 'string' ? data.roomId : ''
        if (!roomId) return
        const target = socketClient.current?.getRoom(roomId) ?? roomsRef.current.find((r) => r.roomId === roomId)
        if (target && openRoomRef.current) {
          try { window.focus() } catch {}
          void openRoomRef.current(target)
        } else {
          pendingOpenRoomRef.current = roomId
        }
        return
      }
      if (data.type === 'SA_CHAT_RESOLVE_PUSH_EVENT') {
        const port = event.ports?.[0]
        if (!port) return
        void (async () => {
          const roomId = typeof data.roomId === 'string' ? data.roomId : ''
          const eventId = typeof data.eventId === 'string' ? data.eventId : ''
          const prefs = notificationPrefsRef.current
          const activeClient = socketClient.current
          const activeSession = sessionRef.current
          if (roomId && isRoomMuted(prefs, roomId)) {
            port.postMessage({ suppress: true, muted: true })
            return
          }
          if (eventId && notificationDedupeRef.current.hasSeen(eventId)) {
            port.postMessage({ suppress: true, handled: true })
            return
          }
          const isVisible = typeof document !== 'undefined' && document.visibilityState === 'visible'
          const isFocused = typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : isVisible
          if (isRoomActivelyFocused({ activeRoomId: activeRoomRef.current, targetRoomId: roomId, visibilityState: document.visibilityState, hasFocus: isFocused })) {
            port.postMessage({ suppress: true, handled: true })
            return
          }
          if (!activeClient || !activeSession || !roomId || !eventId) {
            port.postMessage(null)
            return
          }
          const room = activeClient.getRoom(roomId)
          if (!room) {
            port.postMessage(null)
            return
          }
          if (isEventAlreadyRead(room, activeSession.userId, eventId)) {
            notificationDedupeRef.current.markSeen(eventId)
            port.postMessage({ suppress: true, handled: true })
            return
          }
          try {
            let targetEvent = room.getLiveTimeline().getEvents().find((ev) => ev.getId?.() === eventId)
            if (!targetEvent && typeof activeClient.fetchRoomEvent === 'function') {
              const rawEvent = await activeClient.fetchRoomEvent(roomId, eventId)
              if (rawEvent && typeof rawEvent === 'object') {
                const { MatrixEvent } = await import('matrix-js-sdk')
                targetEvent = new MatrixEvent(rawEvent as Record<string, unknown>)
                if (targetEvent.isEncrypted?.() && typeof activeClient.decryptEventIfNeeded === 'function') {
                  await activeClient.decryptEventIfNeeded(targetEvent).catch(() => undefined)
                }
              }
            }
            if (!targetEvent) {
              port.postMessage(null)
              return
            }
            const classified = classifyMatrixNotificationEvent(targetEvent, room, activeSession.userId, {
              showMessagePreview: prefs.showMessagePreview,
            })
            if (!classified) {
              port.postMessage(targetEvent.getSender?.() === activeSession.userId ? { suppress: true } : null)
              return
            }
            if (classified.kind === 'redaction') {
              port.postMessage({ suppress: true })
              return
            }
            notificationDedupeRef.current.markSeen(classified.eventId)
            port.postMessage({
              suppress: false,
              title: classified.title,
              body: classified.desktopBody,
              silent: !prefs.soundEnabled,
            })
          } catch {
            port.postMessage(null)
          }
        })()
      }
    }

    navigator.serviceWorker.addEventListener('message', onSwMessage)
    return () => {
      cancelled = true
      unsubscribeUpdate?.()
      pwaUpdateControllerRef.current?.dispose()
      pwaUpdateControllerRef.current = null
      navigator.serviceWorker.removeEventListener('message', onSwMessage)
    }
  }, [syncServiceWorkerPrefs])

  useEffect(() => {
    const pendingRoomId = pendingOpenRoomRef.current
    if (!pendingRoomId || !rooms.length || !openRoomRef.current) return
    const target = rooms.find((r) => r.roomId === pendingRoomId && r.getMyMembership() === 'join')
    if (target) {
      pendingOpenRoomRef.current = null
      void openRoomRef.current(target)
    }
  }, [rooms])

  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now()
      let changedActive = false
      for (const [roomId, list] of typingByRoomRef.current.entries()) {
        const pruned = pruneExpiredTypers(list, now)
        if (pruned.length !== list.length) {
          typingByRoomRef.current.set(roomId, pruned)
          if (roomId === activeRoomRef.current) changedActive = true
        }
      }
      if (changedActive) {
        setTypingParticipants(typingByRoomRef.current.get(activeRoomRef.current) ?? [])
      }
    }, 2000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    let current = true
    setScheduledMessages([])
    if (session?.userId) void loadScheduledMessages(session.userId).then((items) => { if (current) setScheduledMessages(items) }).catch((error: unknown) => { if (current) notify(humanError(error)) })
    if (sessionScopeKey) {
      void loadPendingOutboxMessages(sessionScopeKey)
        .then((items) => {
          if (!current) return
          const normalized = items.map((item) => item.status === 'sending'
            ? { ...item, status: 'failed' as const, retryable: true, errorMessage: 'Previous send was interrupted before completion. Ready to retry.' }
            : item)
          outboxRef.current = normalized
          setOutboxItems(normalized)
          for (const item of normalized) {
            if (items.find((orig) => orig.txnId === item.txnId)?.status === 'sending') {
              void savePendingOutboxMessage(item).catch(() => undefined)
            }
          }
          const activeRoom = socketClient.current?.getRoom(activeRoomRef.current)
          if (activeRoom) {
            void import('./matrixChat').then(({ roomMessages }) => { if (current) setMessages(roomMessages(activeRoom, outboxRef.current)) })
          }
        })
        .catch(() => undefined)
    } else {
      outboxRef.current = []
      setOutboxItems([])
    setActiveSection('chats')
    setInvitationBusyRoomId(null)
    setInvitationError('')
    setDismissedInvitations([])
    setRoomMenuRoomId(null)
    setEmptyRoomToRemove(null)
    setEmptyRoomRemoveBusy(false)
    setEmptyRoomRemoveError('')
    }
    return () => { current = false }
  }, [session?.userId, sessionScopeKey])

  useEffect(() => {
    if (!roomMenuRoomId) return
    const closeMenu = () => setRoomMenuRoomId(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu()
    }
    window.addEventListener('mousedown', closeMenu)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', closeMenu)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [roomMenuRoomId])

  useEffect(() => {
    if (!client || !session || syncStatus !== 'connected') return
    const activeClient = client
    const activeUserId = session.userId
    let current = true
    async function sendDueMessages() {
      const due = scheduledMessages.filter((message) => message.userId === activeUserId && message.sendAt <= Date.now() && !scheduledInFlight.current.has(message.id))
      for (const message of due) {
        const room = activeClient.getRoom(message.roomId)
        if (!room || !room.hasEncryptionStateEvent() || !room.getJoinedMembers().some((member) => member.userId !== activeUserId)) continue
        scheduledInFlight.current.add(message.id)
        try {
          const { sendEncryptedText } = await import('./matrixChat')
          await sendEncryptedText(activeClient, room, message.body, message.replyTo, message.id)
          await removeScheduledMessage(message.id)
          scheduledFailureNotified.current.delete(message.id)
          if (current) {
            setScheduledMessages((items) => items.filter((item) => item.id !== message.id))
            notify(`Scheduled message sent to ${room.name || 'your conversation'}.`)
          }
        } catch (error) {
          if (current && !scheduledFailureNotified.current.has(message.id)) {
            scheduledFailureNotified.current.add(message.id)
            notify(`A scheduled message could not be sent yet: ${humanError(error)}`)
          }
        } finally { scheduledInFlight.current.delete(message.id) }
      }
    }
    void sendDueMessages()
    const timer = window.setInterval(() => void sendDueMessages(), 15_000)
    return () => { current = false; window.clearInterval(timer) }
  }, [client, session, syncStatus, scheduledMessages])

  useEffect(() => {
    if (!sending && focusComposerAfterSend.current) {
      focusComposerAfterSend.current = false
      draftInput.current?.focus({ preventScroll: true })
    }
  }, [sending])

  useLayoutEffect(() => {
    const timeline = timelineRef.current
    if (!timeline || !activeId) return
    const previousPosition = preserveTimelinePosition.current
    if (previousPosition) {
      timeline.scrollTop = previousPosition.top + timeline.scrollHeight - previousPosition.height
      preserveTimelinePosition.current = null
    } else if (lastTimelineRoom.current !== activeId || autoScrollTimeline.current) {
      timeline.scrollTo({ top: timeline.scrollHeight, behavior: lastTimelineRoom.current === activeId ? 'smooth' : 'auto' })
    }
    lastTimelineRoom.current = activeId
    autoScrollTimeline.current = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 120
  }, [activeId, messages])

  const refreshActiveTimeline = useCallback((room: sdk.Room) => {
    if (room.roomId !== activeRoomRef.current) return
    void import('./matrixChat').then(({ roomMessages }) => {
      if (room.roomId === activeRoomRef.current) setMessages(roomMessages(room, outboxRef.current))
    })
  }, [])

  const upsertOutboxItem = useCallback((item: PersistedPendingMessage) => {
    const next = [...outboxRef.current.filter((entry) => entry.txnId !== item.txnId), item].sort((a, b) => a.createdAt - b.createdAt)
    outboxRef.current = next
    setOutboxItems(next)
    void savePendingOutboxMessage(item).catch(() => undefined)
  }, [])

  const removeOutboxItem = useCallback((txnId: string) => {
    failedFilesRef.current.delete(txnId)
    if (!outboxRef.current.some((entry) => entry.txnId === txnId)) return
    const next = outboxRef.current.filter((entry) => entry.txnId !== txnId)
    outboxRef.current = next
    setOutboxItems(next)
    void removePendingOutboxMessage(txnId).catch(() => undefined)
  }, [])

  const sendRoomReadReceiptIfVisible = useCallback((matrix: sdk.MatrixClient, room: sdk.Room) => {
    if (!readReceiptsEnabledRef.current || syncStatusRef.current !== 'connected') return
    const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible'
    const isFocused = typeof document === 'undefined' || typeof document.hasFocus !== 'function' ? isVisible : document.hasFocus()
    if (!isVisible || !isFocused || room.getMyMembership() !== 'join') return
    const events = room.getLiveTimeline().getEvents()
    const latestRemote = events.toReversed().find((event) => {
      const id = event.getId()
      if (!id || id.startsWith('~') || room.hasPendingEvent?.(id)) return false
      return (event.getType() === 'm.room.message' || event.getType() === 'm.room.encrypted')
        && event.getSender() !== matrix.getUserId()
    })
    const eventId = latestRemote?.getId()
    if (!latestRemote || !eventId) return
    if (lastReadReceiptSentRef.current.get(room.roomId) === eventId) return
    lastReadReceiptSentRef.current.set(room.roomId, eventId)
    void matrix.sendReadReceipt(latestRemote).catch(() => {
      if (lastReadReceiptSentRef.current.get(room.roomId) === eventId) {
        lastReadReceiptSentRef.current.delete(room.roomId)
      }
    })
  }, [])

  const flushPendingOutbox = useCallback(async (matrix: sdk.MatrixClient) => {
    if (flushingOutboxRef.current || !matrix.getCrypto()) return
    flushingOutboxRef.current = true
    try {
      const matrixApi = await import('./matrixChat')
      const queue = outboxRef.current.toSorted((a, b) => a.createdAt - b.createdAt)
      for (const item of queue) {
        const room = matrix.getRoom(item.roomId)
        if (!room || room.getMyMembership() !== 'join' || !room.hasEncryptionStateEvent()) continue
        const confirmed = matrixApi.hasConfirmedEventForTxn(room, item.txnId, item.sentEventId)
        if (confirmed) {
          removeOutboxItem(item.txnId)
          refreshActiveTimeline(room)
          continue
        }
        if (item.status !== 'queued' && !(item.status === 'failed' && item.retryable)) continue
        if (item.pendingAttachment && !item.uploadedFileContent) {
          const cachedFile = failedFilesRef.current.get(item.txnId)
          if (!cachedFile) {
            upsertOutboxItem({
              ...item,
              status: 'failed',
              retryable: false,
              errorMessage: 'Re-select this file to re-upload the encrypted attachment.',
            })
            refreshActiveTimeline(room)
            continue
          }
          upsertOutboxItem({ ...item, status: 'sending', errorMessage: undefined })
          refreshActiveTimeline(room)
          try {
            setUploadingTxnId(item.txnId)
            setUploadStatus(`Uploading ${cachedFile.name}…`)
            await matrixApi.sendEncryptedFile(matrix, room, cachedFile, {
              transactionId: item.txnId,
              onProgress: (loaded, total) => setUploadStatus(`Uploading ${cachedFile.name} · ${Math.round((loaded / total) * 100)}%`),
              onUploaded: (content) => {
                upsertOutboxItem({ ...item, status: 'sending', uploadedFileContent: content, errorMessage: undefined })
              },
              refreshSession: refreshSessionFnRef.current ?? undefined,
            })
            failedFilesRef.current.delete(item.txnId)
            removeOutboxItem(item.txnId)
            refreshActiveTimeline(room)
          } catch (error) {
            const aborted = error instanceof DOMException && error.name === 'AbortError'
            if (aborted) {
              removeOutboxItem(item.txnId)
            } else {
              upsertOutboxItem({
                ...item,
                status: 'failed',
                retryable: isRetryableSendError(error),
                errorMessage: sanitizeSendErrorMessage(error),
              })
            }
            refreshActiveTimeline(room)
          } finally {
            setUploadingTxnId((current) => current === item.txnId ? null : current)
            setUploadStatus('')
          }
          continue
        }
        upsertOutboxItem({ ...item, status: 'sending', errorMessage: undefined })
        refreshActiveTimeline(room)
        try {
          const result = await matrixApi.resendOrSendPendingMessage(matrix, room, item)
          if (result.alreadyConfirmed || result.event_id) {
            removeOutboxItem(item.txnId)
          }
          refreshActiveTimeline(room)
        } catch (error) {
          if (error instanceof Error && error.message === 'This message is already being sent.') continue
          upsertOutboxItem({
            ...item,
            status: 'failed',
            retryable: isRetryableSendError(error),
            errorMessage: sanitizeSendErrorMessage(error),
          })
          refreshActiveTimeline(room)
        }
      }
    } finally {
      flushingOutboxRef.current = false
    }
  }, [refreshActiveTimeline, removeOutboxItem, upsertOutboxItem])

  const refreshRooms = useCallback((matrix: sdk.MatrixClient) => {
    const next = matrix.getRooms().filter((room) => ['join', 'invite'].includes(room.getMyMembership()))
    setRooms(next.sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp()))
  }, [])

  const sessionIdentityKey = session ? `${session.homeserver}|${session.userId}|${session.deviceId}` : ''

  useEffect(() => {
    const initialSession = sessionRef.current
    if (!sessionIdentityKey || !initialSession) {
      setTabRole('leader')
      setAuthReady(true)
      return
    }
    let mounted = true
    let sessionEnded = false
    let activeClientStarting = false
    let matrix: sdk.MatrixClient | null = null
    let verificationService: MatrixVerificationService | null = null
    let keyBackupService: MatrixKeyBackupService | null = null
    let coordinator: import('./tabCoordinator').MatrixTabCoordinator | null = null
    let refreshTimer: number | undefined
    let accountDataTimer: number | undefined
    let takeoverRetryTimer: number | undefined
    let removeRuntimeListeners: (() => void) | null = null
    let runActiveRefresh: ((force: boolean) => Promise<void>) | null = null
    let startActiveClientRef: (() => Promise<void>) | null = null

    setAuthReady(false)
    setCryptoReady(false)
    setStartupStage('initializing')
    setStartupError('')
    setSyncStatus('starting')
    setSyncError('')

    let loggedOutRecoveryAttempts = 0
    let loggedOutRecoveryTimer: number | undefined
    function stopTimers() {
      if (refreshTimer !== undefined) { window.clearTimeout(refreshTimer); refreshTimer = undefined }
      if (loggedOutRecoveryTimer !== undefined) { window.clearTimeout(loggedOutRecoveryTimer); loggedOutRecoveryTimer = undefined }
      if (accountDataTimer !== undefined) { window.clearTimeout(accountDataTimer); accountDataTimer = undefined }
      if (takeoverRetryTimer !== undefined) { window.clearTimeout(takeoverRetryTimer); takeoverRetryTimer = undefined }
    }

    function teardownActiveMatrix() {
      stopTimers()
      runActiveRefresh = null
      verificationService?.dispose()
      if (verificationServiceRef.current === verificationService) verificationServiceRef.current = null
      verificationService = null
      autoOpenedIncomingRequests.current.clear()
      keyBackupService?.dispose()
      if (keyBackupServiceRef.current === keyBackupService) keyBackupServiceRef.current = null
      keyBackupService = null
      securitySetupRef.current = null
      const oldMatrix = matrix
      matrix = null
      if (oldMatrix) {
        clearSecretStorageKeyStore(oldMatrix)
        try { oldMatrix.stopClient() } catch { /* ignore stopClient failures */ }
        try { oldMatrix.removeAllListeners() } catch { /* ignore listener cleanup failures */ }
      }
      if (socketClient.current === oldMatrix) socketClient.current = null
      setClient((currentClient) => currentClient === oldMatrix ? null : currentClient)
      setCryptoReady(false)
    }

    void (async () => {
      setStartupStage((prev) => advanceStartupStage(prev, 'loading_modules'))
      const [matrixApi, { MatrixTabCoordinator }] = await Promise.all([
        import('./matrixChat'),
        import('./tabCoordinator'),
      ])
      if (!mounted) return
      setStartupStage((prev) => advanceStartupStage(prev, 'restoring_session'))

      const updateActiveSession = (next: MatrixSession) => {
        if (!mounted || sessionEnded) return
        sessionRef.current = next
        setSession(next)
      }

      const finishForcedSessionEnd = async (
        message: string,
        { broadcast = false, preserveCryptoStore = false }: { broadcast?: boolean; preserveCryptoStore?: boolean } = {},
      ) => {
        if (!mounted || sessionEnded) return
        sessionEnded = true
        stopTimers()
        removeRuntimeListeners?.()
        removeRuntimeListeners = null
        runActiveRefresh = null
        const oldMatrix = matrix
        matrix = null
        verificationService?.dispose()
        if (verificationServiceRef.current === verificationService) verificationServiceRef.current = null
        verificationService = null
        keyBackupService?.dispose()
        if (keyBackupServiceRef.current === keyBackupService) keyBackupServiceRef.current = null
        keyBackupService = null
        securitySetupRef.current = null
        const targetSession = sessionRef.current ?? initialSession
        if (preserveCryptoStore) {
          await matrixApi.expireLocalAuthSession(oldMatrix, targetSession)
        } else {
          await matrixApi.clearLocalSessionState(oldMatrix, targetSession, {
            clearScheduledMessages: false,
            clearDeviceId: true,
          })
        }
        const reg = await getActiveSwRegistration()
        await unregisterDeviceWebPush({
          client: null,
          session: targetSession,
          appId: pushGatewayConfig.appId,
          registration: reg,
        }).catch(() => undefined)
        void postToServiceWorker({ type: 'SA_CHAT_CLEAR_PREFS' })
        if (broadcast) coordinator?.broadcastSessionTerminated(message, { preserveCryptoStore })
        coordinator?.dispose()
        if (coordinatorRef.current === coordinator) coordinatorRef.current = null
        clearInsecureLanTestMode()
        setInsecureTestMode(false)
        resetWorkspace()
        setDialogError(message)
        setSession(null)
        setAuthReady(true)
      }

      const startActiveClient = async () => {
        const latestSession = sessionRef.current
        if (!mounted || sessionEnded || activeClientStarting || matrix || !latestSession) return
        activeClientStarting = true
        setSyncStatus('starting')
        setSyncError('')
        try {
          setStartupStage((prev) => advanceStartupStage(prev, 'connecting'))
          const connectedMatrix = await matrixApi.connectMatrix(latestSession, {
            coordinator: coordinator ?? undefined,
            onTokenRefresh: updateActiveSession,
          })
          if (!mounted || sessionEnded || coordinator?.currentRole !== 'leader') {
            connectedMatrix.stopClient()
            connectedMatrix.removeAllListeners()
            clearSecretStorageKeyStore(connectedMatrix)
            return
          }
          matrix = connectedMatrix
          const refreshedSaved = matrixApi.getSavedSession()
          if (refreshedSaved && refreshedSaved.userId === latestSession.userId && refreshedSaved.deviceId === latestSession.deviceId) {
            updateActiveSession(refreshedSaved)
          }

          verificationService = new MatrixVerificationService(connectedMatrix, latestSession.userId, latestSession.deviceId, {
            isSecureContext: () => window.isSecureContext,
            onSnapshot: (snapshot) => {
              if (!mounted) return
              setVerificationSnapshot(snapshot)
              const newIncoming = snapshot.flows.find((flow) => flow.direction === 'incoming' && !flow.completed && flow.phase !== VerificationPhase.Done && flow.phase !== VerificationPhase.Cancelled && flow.timeoutMs !== 0 && !autoOpenedIncomingRequests.current.has(flow.requestKey))
              if (newIncoming) {
                autoOpenedIncomingRequests.current.add(newIncoming.requestKey)
                setShowVerificationDialog(true)
              }
            },
          })
          verificationServiceRef.current = verificationService
          verificationService.start()
          const secretStorageKeyStore = getSecretStorageKeyStore(connectedMatrix)
          if (!secretStorageKeyStore) throw new Error('Secret Storage callbacks are unavailable for this Matrix session.')
          const securitySetup: MatrixSecuritySetup = new MatrixSecuritySetup(
            connectedMatrix,
            latestSession.userId,
            secretStorageKeyStore,
            () => window.isSecureContext,
            {
              sessionGuard: (): boolean =>
                mounted
                && !sessionEnded
                && !loggingOutRef.current
                && securitySetupRef.current === securitySetup
                && sessionRef.current?.userId === latestSession.userId,
            },
          )
          securitySetupRef.current = securitySetup
          keyBackupService = new MatrixKeyBackupService(connectedMatrix, latestSession.userId, {
            keyStore: secretStorageKeyStore,
            onBackupSnapshot: (snapshot) => {
              if (!mounted) return
              setBackupSnapshot(snapshot)
            },
            onRecoveryProgress: (progress) => {
              if (!mounted) return
              setRecoveryProgress(progress)
              if (progress.stage === 'done' && matrix) {
                refreshRooms(matrix)
                const activeRoom = matrix.getRoom(activeRoomRef.current)
                if (activeRoom) {
                  setMessages(matrixApi.roomMessages(activeRoom, outboxRef.current))
                }
              }
            },
          })
          keyBackupServiceRef.current = keyBackupService
          keyBackupService.start()
          setStartupStage((prev) => advanceStartupStage(prev, 'verifying_security'))
          socketClient.current = connectedMatrix
          setClient(connectedMatrix)

          const scheduleRefresh = (targetSession: MatrixSession) => {
            if (!mounted || sessionEnded) return
            if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
            const delay = matrixApi.computeNextRefreshDelayMs(targetSession)
            refreshTimer = window.setTimeout(() => void runRefresh(false), delay)
          }

          const runRefresh = async (force: boolean): Promise<MatrixSession | null> => {
            const currentSession = sessionRef.current
            if (!mounted || sessionEnded || !matrix || !currentSession || coordinator?.currentRole !== 'leader') return null
            try {
              const next = await matrixApi.refreshMatrixSession(matrix, currentSession, {
                coordinator: coordinator ?? undefined,
                onTokenRefresh: updateActiveSession,
                force,
              })
              updateActiveSession(next)
              scheduleRefresh(next)
              return next
            } catch (error) {
              if (!mounted || sessionEnded) return null
              const message = humanError(error)
              if (matrixApi.isSessionExpiredError(error)) {
                const softExpired = Boolean(
                  (currentSession.sessionExpiresAt && Date.now() >= currentSession.sessionExpiresAt)
                  || matrixApi.isSoftLogoutError(error),
                )
                await finishForcedSessionEnd(message, { broadcast: true, preserveCryptoStore: softExpired })
              } else {
                notify(`Could not refresh your session: ${message}`)
                refreshTimer = window.setTimeout(() => void runRefresh(false), 30_000)
              }
              return null
            }
          }
          runActiveRefresh = async (force: boolean) => { await runRefresh(force) }
          refreshSessionFnRef.current = () => runRefresh(false)

          const onSessionLoggedOut = async () => {
            if (!mounted || sessionEnded || loggingOutRef.current) return
            const currentSession = sessionRef.current
            let recovery: Awaited<ReturnType<typeof matrixApi.recoverSessionAfterLoggedOutEvent>> | undefined
            if (matrix) {
              recovery = await matrixApi.recoverSessionAfterLoggedOutEvent(matrix, currentSession, {
                coordinator: coordinator ?? undefined,
                onTokenRefresh: updateActiveSession,
              })
              if (recovery.recovered) {
                loggedOutRecoveryAttempts = 0
                if (loggedOutRecoveryTimer !== undefined) {
                  window.clearTimeout(loggedOutRecoveryTimer)
                  loggedOutRecoveryTimer = undefined
                }
                updateActiveSession(recovery.session)
                scheduleRefresh(recovery.session)
                return
              }
            }
            const recoveryErr = (recovery as { error?: unknown } | undefined)?.error
            if (recovery && !matrixApi.isSessionExpiredError(recoveryErr)) {
              const transientMsg = humanError(recoveryErr)
              setSyncStatus('offline')
              setSyncError(transientMsg)
              notify(`Temporarily unable to verify your session: ${transientMsg}`)
              if (loggedOutRecoveryAttempts < 3) {
                loggedOutRecoveryAttempts += 1
                const backoffMs = 5_000 * Math.pow(2, loggedOutRecoveryAttempts - 1)
                if (loggedOutRecoveryTimer !== undefined) window.clearTimeout(loggedOutRecoveryTimer)
                loggedOutRecoveryTimer = window.setTimeout(() => {
                  loggedOutRecoveryTimer = undefined
                  void onSessionLoggedOut()
                }, backoffMs)
              }
              return
            }
            const softExpired = Boolean(
              (currentSession?.sessionExpiresAt && Date.now() >= currentSession.sessionExpiresAt)
              || matrixApi.isSoftLogoutError(recoveryErr),
            )
            await finishForcedSessionEnd(
              'Your Matrix session expired or was signed out from another device. Please sign in again.',
              { broadcast: true, preserveCryptoStore: softExpired },
            )
          }

          scheduleRefresh(sessionRef.current ?? latestSession)

          const observedTypingMembers = new WeakSet<sdk.RoomMember>()
          const attachRoomTyping = (room: sdk.Room) => room.getMembers().forEach((member) => {
            if (observedTypingMembers.has(member)) return
            observedTypingMembers.add(member)
            member.on(matrixApi.MatrixEvents.Typing, (_event: sdk.MatrixEvent, changedMember: sdk.RoomMember) => {
              if (!typingEnabledRef.current || changedMember.userId === latestSession.userId) return
              const nextList = upsertTypingParticipant(
                typingByRoomRef.current.get(changedMember.roomId) ?? [],
                {
                  userId: changedMember.userId,
                  displayName: changedMember.name || changedMember.userId,
                  typing: Boolean(changedMember.typing),
                },
                latestSession.userId,
              )
              typingByRoomRef.current.set(changedMember.roomId, nextList)
              if (changedMember.roomId === activeRoomRef.current) {
                setTypingParticipants(nextList)
              }
            })
          })
          const reconcileRoomOutbox = (room: sdk.Room) => {
            for (const item of [...outboxRef.current]) {
              if (item.roomId !== room.roomId) continue
              if (matrixApi.hasConfirmedEventForTxn(room, item.txnId, item.sentEventId)) {
                removeOutboxItem(item.txnId)
              }
            }
          }
          const observedTimelineEvents = new WeakSet<sdk.MatrixEvent>()
          const observedRooms = new WeakSet<sdk.Room>()
          let lastSyncState: sdk.SyncState | null = null
          const syncListener = (state: sdk.SyncState) => {
            if (!mounted || sessionEnded || !matrix) return
            const transition = matrixApi.deriveSyncTransitionState(lastSyncState, state, Boolean(matrix.getCrypto()))
            lastSyncState = state
            if (transition.syncStatus === 'connected') {
              syncStatusRef.current = 'connected'
              setSyncStatus('connected')
              setSyncError('')
              if (transition.cryptoReady !== null) setCryptoReady(transition.cryptoReady)
              if (transition.authReady) {
                setStartupStage('ready')
                setStartupError('')
                setAuthReady(true)
              }
              if (transition.refreshSecurityStatus) {
                void securitySetup.getStatus().then(setSecuritySetupStatus).catch(() => setSecuritySetupStatus(null))
                void keyBackupService?.checkOnStartupOrReconnect().catch(() => undefined)
              }
              if (transition.recoveredFromDrop && sessionRef.current && matrixApi.shouldRefreshOnReconnect(sessionRef.current)) {
                void runRefresh(false)
                void keyBackupService?.checkOnStartupOrReconnect().catch(() => undefined)
              }
              refreshRooms(matrix)
              matrix.getRooms().forEach((r) => { attachRoomTimeline(r); attachRoomTyping(r); reconcileRoomOutbox(r) })
              verificationService?.setObservedRooms(
                matrix.getRooms()
                  .filter((r) => r.getMyMembership() === 'join' && r.hasEncryptionStateEvent())
                  .map((r) => r.roomId),
              )
              try {
                verificationService?.reconcileInProgressRequests()
              } catch (error) {
                console.warn('[SA Chat verification] sync-reconcile-error', error instanceof Error ? error.name : typeof error)
              }
              recomputeUnreadCounts(matrix)
              if (!initialSyncDoneRef.current) {
                for (const r of matrix.getRooms()) {
                  for (const ev of r.getLiveTimeline?.().getEvents?.() ?? []) {
                    const id = ev.getId?.()
                    if (id) historicalEventIdsRef.current.add(id)
                  }
                }
              }
              initialSyncDoneRef.current = true
              const selected = matrix.getRoom(activeRoomRef.current)
              if (selected) {
                setMessages(matrixApi.roomMessages(selected, outboxRef.current))
                sendRoomReadReceiptIfVisible(matrix, selected)
              }
              void flushPendingOutbox(matrix)
            } else if (transition.syncStatus === 'offline') {
              verificationService?.reportConnectionLoss(state)
              syncStatusRef.current = 'offline'
              setSyncStatus('offline')
              if (transition.cryptoReady !== null) setCryptoReady(transition.cryptoReady)
              setSyncError('The homeserver connection was interrupted. SA Chat will try to reconnect; your queued encrypted messages stay safe on this device.')
              if (transition.authReady) setAuthReady(true)
              if (transition.terminalStop) {
                verificationService?.dispose()
                if (verificationServiceRef.current === verificationService) verificationServiceRef.current = null
                keyBackupService?.dispose()
                if (keyBackupServiceRef.current === keyBackupService) keyBackupServiceRef.current = null
                clearSecretStorageKeyStore(matrix)
                securitySetupRef.current = null
              }
            }
          }
          const recomputeUnreadCounts = (targetMatrix: sdk.MatrixClient) => {
            const nextUnread: Record<string, number> = {}
            const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible'
            const isFocused = typeof document === 'undefined' || typeof document.hasFocus !== 'function' ? isVisible : document.hasFocus()
            for (const r of targetMatrix.getRooms()) {
              if (r.getMyMembership() !== 'join') continue
              const isViewing = isRoomActivelyFocused({
                activeRoomId: activeRoomRef.current,
                targetRoomId: r.roomId,
                visibilityState: isVisible ? 'visible' : 'hidden',
                hasFocus: isFocused,
              })
              const count = computeRoomUnreadCount(r, latestSession.userId, isViewing)
              if (count > 0) nextUnread[r.roomId] = count
            }
            setUnreadByRoom(nextUnread)
            coordinator?.broadcastUnreadCounts(nextUnread)
          }
          const dispatchIncomingActivity = (
            event: sdk.MatrixEvent,
            room: sdk.Room,
            timelineMeta?: { toStartOfTimeline?: boolean; removed?: boolean; liveEvent?: boolean },
          ) => {
            if (!mounted || sessionEnded) return
            const eventId = event.getId?.() ?? ''
            const isHistorical = Boolean(eventId && historicalEventIdsRef.current.has(eventId))
            const alreadyRead = Boolean(eventId && isEventAlreadyRead(room, latestSession.userId, eventId))
            if (!shouldNotifyForTimelineEvent({
              initialSyncDone: initialSyncDoneRef.current,
              isLeader: tabRoleRef.current === 'leader',
              toStartOfTimeline: timelineMeta?.toStartOfTimeline,
              removed: timelineMeta?.removed,
              liveEvent: timelineMeta?.liveEvent,
              isHistoricalEvent: isHistorical,
              alreadyRead,
            })) {
              if (eventId && (isHistorical || alreadyRead)) {
                notificationDedupeRef.current.markSeen(eventId)
              }
              return
            }
            const prefs = notificationPrefsRef.current
            const classified = classifyMatrixNotificationEvent(event, room, latestSession.userId, {
              showMessagePreview: prefs.showMessagePreview,
            })
            if (!classified) return
            if (classified.kind === 'redaction') {
              if (classified.targetEventId && swRegistrationRef.current && typeof swRegistrationRef.current.getNotifications === 'function') {
                void swRegistrationRef.current.getNotifications({ tag: buildNotificationTag(room.roomId, classified.targetEventId) })
                  .then((items) => items.forEach((n) => n.close()))
                  .catch(() => undefined)
              }
              return
            }
            if (!notificationDedupeRef.current.markSeen(classified.eventId)) return
            coordinator?.broadcastActivityNotification({
              eventId: classified.eventId,
              roomId: classified.roomId,
              title: classified.title,
              body: classified.inAppBody,
              kind: classified.kind,
            })
            if (isRoomMuted(prefs, room.roomId)) {
              void postToServiceWorker({ type: 'SA_CHAT_MARK_EVENT_SEEN', eventId: classified.eventId })
              return
            }
            const isVisible = typeof document !== 'undefined' && document.visibilityState === 'visible'
            const isFocused = typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : isVisible
            if (isRoomActivelyFocused({ activeRoomId: activeRoomRef.current, targetRoomId: room.roomId, visibilityState: document.visibilityState, hasFocus: isFocused })) {
              void postToServiceWorker({ type: 'SA_CHAT_MARK_EVENT_SEEN', eventId: classified.eventId })
              return
            }

            if (prefs.soundEnabled) {
              playNotificationChime()
            }
            const permissionNow = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
            if (prefs.desktopEnabled && permissionNow === 'granted') {
              void dispatchOsNotification(
                {
                  title: classified.title,
                  body: classified.desktopBody,
                  roomId: classified.roomId,
                  eventId: classified.eventId,
                  kind: classified.kind,
                  silent: !prefs.soundEnabled,
                },
                {
                  permission: permissionNow,
                  serviceWorkerRegistration: swRegistrationRef.current,
                  onFocusAndOpenRoom: (targetRoomId) => {
                    const target = matrix?.getRoom(targetRoomId) ?? roomsRef.current.find((r) => r.roomId === targetRoomId)
                    if (target) void openRoom(target)
                  },
                },
              ).then((res) => {
                if (!res.shown || res.channel !== 'service-worker') {
                  void postToServiceWorker({ type: 'SA_CHAT_MARK_EVENT_SEEN', eventId: classified.eventId })
                }
              })
            } else {
              void postToServiceWorker({ type: 'SA_CHAT_MARK_EVENT_SEEN', eventId: classified.eventId })
            }
          }
          const updateRoom = (room: sdk.Room) => {
            if (!mounted || !matrix) return
            reconcileRoomOutbox(room)
            refreshRooms(matrix)
            recomputeUnreadCounts(matrix)
            if (room.roomId === activeRoomRef.current) {
              setMessages(matrixApi.roomMessages(room, outboxRef.current))
            }
          }
          const attachEventLifecycle = (event: sdk.MatrixEvent, room: sdk.Room) => {
            const eventId = event.getId?.()
            if (!initialSyncDoneRef.current && eventId) {
              historicalEventIdsRef.current.add(eventId)
            }
            if (observedTimelineEvents.has(event)) return
            observedTimelineEvents.add(event)
            if (event.isEncrypted?.() || event.getType?.() === 'm.room.encrypted') {
              const onDecrypted = () => {
                event.removeListener?.(matrixApi.MatrixEvents.Decrypted, onDecrypted)
                updateRoom(room)
                dispatchIncomingActivity(event, room)
              }
              event.on(matrixApi.MatrixEvents.Decrypted, onDecrypted)
            }
            event.on(matrixApi.MatrixEvents.Replaced, () => updateRoom(room))
          }
          const roomTimelineListener = (
            event: sdk.MatrixEvent,
            room: sdk.Room,
            toStartOfTimeline?: boolean,
            removed?: boolean,
            data?: { liveEvent?: boolean },
          ) => {
            if (toStartOfTimeline === true || data?.liveEvent === false) {
              const id = event.getId?.()
              if (id) historicalEventIdsRef.current.add(id)
            }
            attachEventLifecycle(event, room)
            if (
              matrix
              && !toStartOfTimeline
              && !removed
              && data?.liveEvent !== false
              && room.roomId === activeRoomRef.current
              && event.getSender() !== latestSession.userId
              && (event.getType() === 'm.room.message' || event.getType() === 'm.room.encrypted')
            ) {
              sendRoomReadReceiptIfVisible(matrix, room)
            }
            updateRoom(room)
            dispatchIncomingActivity(event, room, {
              toStartOfTimeline,
              removed,
              liveEvent: data?.liveEvent,
            })
          }
          const localEchoListener = (event: sdk.MatrixEvent, room: sdk.Room) => {
            if (!mounted || !matrix) return
            const txnId = event.getTxnId?.() ?? event.getUnsigned?.()?.transaction_id
            if (txnId) {
              const existing = outboxRef.current.find((entry) => entry.txnId === txnId)
              if (event.status === 'cancelled') {
                removeOutboxItem(txnId)
              } else if (matrixApi.hasConfirmedEventForTxn(room, txnId, event.getId())) {
                removeOutboxItem(txnId)
              } else if (existing) {
                const nextStatus = matrixApi.mapSdkStatusToDeliveryStatus(event.status)
                if (nextStatus === 'sent' && event.getId() && !event.getId()!.startsWith('~')) {
                  removeOutboxItem(txnId)
                } else if (nextStatus === 'failed') {
                  upsertOutboxItem({
                    ...existing,
                    status: 'failed',
                    retryable: isRetryableSendError(event.error),
                    errorMessage: sanitizeSendErrorMessage(event.error),
                  })
                } else if (nextStatus === 'sending' || nextStatus === 'queued') {
                  if (existing.status !== nextStatus) {
                    upsertOutboxItem({ ...existing, status: nextStatus, errorMessage: undefined })
                  }
                }
              }
            }
            updateRoom(room)
          }
          const attachRoomTimeline = (room: sdk.Room) => {
            if (observedRooms.has(room)) return
            observedRooms.add(room)
            room.getLiveTimeline().getEvents().forEach((event) => attachEventLifecycle(event, room))
            room.on(matrixApi.MatrixEvents.RoomTimeline, roomTimelineListener)
            room.on(matrixApi.MatrixEvents.TimelineReset, (resetRoom: sdk.Room) => updateRoom(resetRoom ?? room))
            room.on(matrixApi.MatrixEvents.LocalEchoUpdated, localEchoListener)
            room.on(matrixApi.MatrixEvents.Redaction, () => updateRoom(room))
            room.on(matrixApi.MatrixEvents.RedactionCancelled, () => updateRoom(room))
            room.on(matrixApi.MatrixEvents.Receipt, () => updateRoom(room))
          }
          connectedMatrix.getRooms().forEach(attachRoomTimeline)
          connectedMatrix.getRooms().forEach(attachRoomTyping)
          const newRoomListener = (room: sdk.Room) => { attachRoomTimeline(room); attachRoomTyping(room) }
          const eventListener = (event: sdk.MatrixEvent) => {
            if (!matrix) return
            const roomId = event.getRoomId()
            const room = roomId ? matrix.getRoom(roomId) : null
            if (room) updateRoom(room)
          }
          const accountDataListener = (event: sdk.MatrixEvent) => {
            if (!mounted) return
            const type = event.getType()
            if (type.startsWith('m.secret_storage.') || type.startsWith('m.cross_signing.') || type.startsWith('m.megolm_backup.')) {
              if (accountDataTimer !== undefined) window.clearTimeout(accountDataTimer)
              accountDataTimer = window.setTimeout(() => {
                accountDataTimer = undefined
                if (!mounted) return
                void securitySetup.getStatus().then(setSecuritySetupStatus).catch(() => undefined)
                void keyBackupService?.refreshStatus({ silentCacheUnlock: true }).catch(() => undefined)
                void verificationService?.refreshDevices()
              }, 100)
            }
          }
          connectedMatrix.on(matrixApi.MatrixEvents.Sync, syncListener)
          connectedMatrix.on(matrixApi.MatrixEvents.Event, eventListener)
          connectedMatrix.on(matrixApi.MatrixEvents.Room, newRoomListener)
          connectedMatrix.on(matrixApi.MatrixEvents.AccountData, accountDataListener)
          connectedMatrix.on(matrixApi.MatrixEvents.SessionLoggedOut, () => void onSessionLoggedOut())
          setStartupStage((prev) => advanceStartupStage(prev, 'syncing'))
          await matrixApi.startMatrixSync(connectedMatrix)
        } catch (error) {
          if (!mounted || sessionEnded) return
          const message = humanError(error)
          setSyncStatus('offline')
          setSyncError(message)
          if (matrixApi.isSessionExpiredError(error)) {
            setAuthReady(true)
            const currentSession = sessionRef.current
            const softExpired = Boolean(
              (currentSession?.sessionExpiresAt && Date.now() >= currentSession.sessionExpiresAt)
              || matrixApi.isSoftLogoutError(error),
            )
            await finishForcedSessionEnd(message, { broadcast: true, preserveCryptoStore: softExpired })
          } else {
            setStartupStage('error')
            setStartupError(message)
            notify(message)
          }
        } finally {
          activeClientStarting = false
        }
      }
      startActiveClientRef = startActiveClient

      const onOnlineReconnect = () => {
        const currentSession = sessionRef.current
        if (!mounted || sessionEnded || !currentSession || coordinator?.currentRole !== 'leader') return
        if (!matrix && !activeClientStarting) {
          void startActiveClientRef?.()
          return
        }
        if (matrix) {
          matrix.retryImmediately?.()
          if (syncStatusRef.current === 'connected') {
            void flushPendingOutbox(matrix)
          }
        }
        if (matrixApi.shouldRefreshOnReconnect(currentSession)) {
          void runActiveRefresh?.(false)
        }
      }

      const onVisibilityChange = () => {
        if (document.visibilityState !== 'visible') return
        const currentSession = sessionRef.current
        if (!mounted || sessionEnded || !currentSession || coordinator?.currentRole !== 'leader') return
        if (matrix) {
          const activeRoom = matrix.getRoom(activeRoomRef.current)
          if (activeRoom) sendRoomReadReceiptIfVisible(matrix, activeRoom)
          if (matrixApi.shouldRefreshOnReconnect(currentSession)) {
            void runActiveRefresh?.(false)
          }
        }
      }

      coordinator = new MatrixTabCoordinator(
        { homeserver: initialSession.homeserver, userId: initialSession.userId, deviceId: initialSession.deviceId },
        {
          onRoleChange: (role) => {
            if (!mounted || sessionEnded) return
            setTabRole(role)
            if (role === 'leader') {
              void startActiveClient()
            } else {
              teardownActiveMatrix()
              setAuthReady(true)
              setSyncStatus('offline')
              setSyncError('This Matrix device session is active in another browser tab.')
            }
          },
          onTokensSynced: (synced) => {
            const current = sessionRef.current
            if (!mounted || sessionEnded || !current) return
            const merged: MatrixSession = {
              ...current,
              accessToken: synced.accessToken,
              ...(synced.refreshToken !== undefined ? { refreshToken: synced.refreshToken } : {}),
              ...(synced.accessTokenExpiresAt !== undefined ? { accessTokenExpiresAt: synced.accessTokenExpiresAt } : {}),
            }
            matrixApi.saveSession(merged)
            updateActiveSession(merged)
            if (matrix) {
              matrix.setAccessToken(merged.accessToken)
              if (matrix.http?.opts && merged.refreshToken) {
                matrix.http.opts.refreshToken = merged.refreshToken
              }
            }
          },
          onSessionTerminated: (reason, details) => {
            void finishForcedSessionEnd(reason || 'Your Matrix session ended in another tab. Please sign in again.', { preserveCryptoStore: Boolean(details?.preserveCryptoStore) })
          },
          onUnreadSynced: (syncedUnread) => {
            if (!mounted || sessionEnded) return
            setUnreadByRoom(syncedUnread)
          },
          onActivityNotification: (notification) => {
            if (!mounted || sessionEnded) return
            notificationDedupeRef.current.markSeen(notification.eventId)
          },
          onTakeoverRequested: () => {
            if (!mounted || sessionEnded) return
            teardownActiveMatrix()
            setTabRole('standby')
            setSyncStatus('offline')
            setSyncError('Control moved to another browser tab.')
            setAuthReady(true)
            coordinator?.release()
            takeoverRetryTimer = window.setTimeout(() => {
              takeoverRetryTimer = undefined
              if (mounted && !sessionEnded) void coordinator?.start()
            }, 60)
          },
        },
      )
      coordinatorRef.current = coordinator

      const onPageHide = () => {
        teardownActiveMatrix()
        coordinator?.release()
      }

      window.addEventListener('online', onOnlineReconnect)
      document.addEventListener('visibilitychange', onVisibilityChange)
      window.addEventListener('pagehide', onPageHide)
      removeRuntimeListeners = () => {
        window.removeEventListener('online', onOnlineReconnect)
        document.removeEventListener('visibilitychange', onVisibilityChange)
        window.removeEventListener('pagehide', onPageHide)
      }

      const initialRole = await coordinator.start()
      if (!mounted || sessionEnded) return
      setTabRole(initialRole)
      if (initialRole === 'standby') {
        setAuthReady(true)
        setSyncStatus('offline')
        setSyncError('This Matrix device session is active in another browser tab.')
      }
    })()

    return () => {
      mounted = false
      sessionEnded = true
      removeRuntimeListeners?.()
      removeRuntimeListeners = null
      teardownActiveMatrix()
      coordinator?.dispose()
      if (coordinatorRef.current === coordinator) coordinatorRef.current = null
    }
  }, [sessionIdentityKey, refreshRooms, startupRetryToken])

  useEffect(() => {
    const activeMemberIds = active ? active.getJoinedMembers().map((member) => member.userId) : []
    const activeFlowUserIds = verificationSnapshot.flows
      .filter((flow) => (
        !flow.completed
        && flow.phase !== VerificationPhase.Done
        && flow.phase !== VerificationPhase.Cancelled
        && flow.timeoutMs !== 0
      ))
      .map((flow) => flow.otherUserId)
    verificationServiceRef.current?.setObservedUsers([
      session?.userId,
      peerUserId,
      selectedVerificationContactId ?? undefined,
      ...activeMemberIds,
      ...activeFlowUserIds,
    ])
    if (client) {
      verificationServiceRef.current?.setObservedRooms(
        rooms
          .filter((room) => room.getMyMembership() === 'join' && room.hasEncryptionStateEvent())
          .map((room) => room.roomId),
      )
    }
  }, [client, active, session?.userId, peerUserId, selectedVerificationContactId, rooms, verificationSnapshot.flows])

  useEffect(() => {
    if (!client || !active || active.getMyMembership() !== 'join') { setMessages([]); setTypingParticipants([]); return }
    let list = pruneExpiredTypers(typingByRoomRef.current.get(active.roomId) ?? [])
    for (const member of active.getMembers()) {
      if (member.userId !== session?.userId && member.typing) {
        list = upsertTypingParticipant(list, {
          userId: member.userId,
          displayName: member.name || member.userId,
          typing: true,
        }, session?.userId)
      }
    }
    typingByRoomRef.current.set(active.roomId, list)
    setTypingParticipants(list)
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      setUnreadByRoom((prev) => {
        if (!prev[active.roomId]) return prev
        const next = { ...prev }
        delete next[active.roomId]
        coordinatorRef.current?.broadcastUnreadCounts(next)
        return next
      })
    }
    void import('./matrixChat').then(({ roomMessages }) => setMessages(roomMessages(active, outboxRef.current)))
    sendRoomReadReceiptIfVisible(client, active)
  }, [activeId, client, active, session?.userId, sendRoomReadReceiptIfVisible])

  useEffect(() => {
    const roomId = activeId
    return () => {
      if (
        client
        && roomId
        && !loggingOutRef.current
        && !loggedOutClientsRef.current.has(client)
        && client.getRoom(roomId)?.getMyMembership() === 'join'
      ) {
        void client.sendTyping(roomId, false, 0).catch(() => undefined)
      }
    }
  }, [activeId, client])

  function notify(text: string) { setToast(text); window.setTimeout(() => setToast(''), 3200) }

  async function runVerificationAction(action: (service: MatrixVerificationService) => Promise<unknown> | void) {
    const service = verificationServiceRef.current
    if (!service) { notify('The Matrix verification service is not connected yet.'); return }
    if (!window.isSecureContext) { notify('Device verification requires a secure browser context such as HTTPS or localhost. Insecure LAN test mode cannot verify identity.'); return }
    if (syncStatus !== 'connected') { notify('Wait for SA Chat to reconnect before verifying a device.'); return }
    setVerificationBusy(true)
    setVerificationActionError(null)
    try {
      await action(service)
      setVerificationSnapshot(service.getSnapshot())
      setShowVerificationDialog(true)
    } catch (error) {
      service.reportActionError(error)
      const message = humanError(error)
      setVerificationActionError(message)
      notify(message)
    }
    finally { setVerificationBusy(false) }
  }

  async function refreshSecuritySetupStatus() {
    const setup = securitySetupRef.current
    if (!setup) return null
    try {
      const status = await setup.getStatus()
      setSecuritySetupStatus(status)
      return status
    } catch (error) {
      setSecuritySetupStatus(null)
      notify(humanError(error))
      return null
    }
  }

  async function runSecuritySetup(prompts: SecuritySetupPrompts, restoreExistingKeys = false) {
    const setup = securitySetupRef.current
    if (!setup) throw new Error('Matrix security setup is not connected.')
    if (syncStatus !== 'connected') throw new Error('Wait for the Matrix connection before setting up or restoring keys.')
    setSecuritySetupBusy(true)
    try {
      const preSetupHasBackup = Boolean(securitySetupStatus?.keyBackupExists)
      const status = await setup.setup(prompts, restoreExistingKeys)
      setSecuritySetupStatus(status)
      await verificationServiceRef.current?.refreshDevices()
      const verification = verificationServiceRef.current
      if (verification) setVerificationSnapshot(verification.getSnapshot())
      if (!preSetupHasBackup && keyBackupServiceRef.current) {
        await keyBackupServiceRef.current.setupAndUploadHistoricalBackup().catch((backupError) => {
          notify(humanError(backupError))
        })
      } else {
        await keyBackupServiceRef.current?.refreshStatus({ forceServerCheck: true, silentCacheUnlock: true }).catch(() => undefined)
      }
      notify('Cross-signing and Secret Storage are ready on this device.')
      return status
    } finally { setSecuritySetupBusy(false) }
  }

  async function copyMessage(text: string) {
    try { await navigator.clipboard.writeText(text); notify('Message copied') }
    catch { notify('Clipboard access is not available in this browser.') }
  }

  function updateDraft(value: string) {
    setDraft(value)
    if (!typingEnabled || tabRoleRef.current !== 'leader' || syncStatusRef.current !== 'connected') return
    if (!client || !active || !canSend) return
    const roomId = active.roomId
    if (!value.trim()) { stopTyping(roomId); return }
    const now = Date.now()
    if (now - lastTypingSentAt.current >= TYPING_DEBOUNCE_MS) {
      lastTypingSentAt.current = now
      void client.sendTyping(roomId, true, 15_000).catch(() => undefined)
    }
    if (typingTimeout.current !== undefined) window.clearTimeout(typingTimeout.current)
    typingTimeout.current = window.setTimeout(() => {
      if (tabRoleRef.current === 'leader' && !loggingOutRef.current && !loggedOutClientsRef.current.has(client)) {
        void client.sendTyping(roomId, false, 0).catch(() => undefined)
      }
      typingTimeout.current = undefined
      lastTypingSentAt.current = 0
    }, TYPING_IDLE_STOP_MS)
  }

  function stopTyping(roomId = activeRoomRef.current) {
    if (typingTimeout.current !== undefined) window.clearTimeout(typingTimeout.current)
    typingTimeout.current = undefined
    lastTypingSentAt.current = 0
    if (
      client
      && roomId
      && tabRoleRef.current === 'leader'
      && !loggingOutRef.current
      && !loggedOutClientsRef.current.has(client)
      && client.getRoom(roomId)?.getMyMembership() === 'join'
    ) {
      void client.sendTyping(roomId, false, 0).catch(() => undefined)
    }
  }

  function insertChatEmoji(emoji: string) {
    const input = draftInput.current
    const start = input?.selectionStart ?? draft.length
    const end = input?.selectionEnd ?? draft.length
    const next = `${draft.slice(0, start)}${emoji}${draft.slice(end)}`
    updateDraft(next)
    setRecentReactionEmojis((current) => [emoji, ...current.filter((item) => item !== emoji)].slice(0, 12))
    window.requestAnimationFrame(() => {
      input?.focus({ preventScroll: true })
      input?.setSelectionRange(start + emoji.length, start + emoji.length)
    })
  }

  async function scheduleCurrentMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const body = draft.trim()
    const sendAt = new Date(scheduleAt).getTime()
    if (!window.crypto?.subtle || !window.indexedDB) {
      notify('Encrypted scheduled messages require secure browser storage. Open SA Chat using HTTPS.')
      return
    }
    if (!session || !active || !client || !canSend || !body || sending || !Number.isFinite(sendAt) || sendAt <= Date.now()) {
      notify('Choose a future date and time for a message in an encrypted conversation.')
      return
    }
    const message: ScheduledMessage = {
      id: createTransactionId(),
      userId: session.userId,
      roomId: active.roomId,
      body,
      sendAt,
      createdAt: Date.now(),
      ...(replyingTo?.id ? { replyTo: replyingTo.id } : {}),
    }
    setBusy(true)
    try {
      await saveScheduledMessage(message)
      setScheduledMessages((items) => [...items, message].sort((a, b) => a.sendAt - b.sendAt))
      setDraft('')
      setReplyingTo(null)
      setShowScheduleDialog(false)
      setShowEmojiPicker(false)
      notify('Message scheduled on this device.')
    } catch (error) { notify(`Could not schedule this message: ${humanError(error)}`) }
    finally { setBusy(false) }
  }

  async function cancelScheduledMessage(message: ScheduledMessage) {
    try {
      await removeScheduledMessage(message.id)
      setScheduledMessages((items) => items.filter((item) => item.id !== message.id))
      notify('Scheduled message cancelled.')
    } catch (error) { notify(humanError(error)) }
  }

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (authSubmittingRef.current) return
    if (!isSecureOrTestContext()) {
      setDialogError(isInsecureLanTestModeSupported() ? 'Use HTTPS to sign in. For private LAN testing only, enable the insecure test mode first.' : 'Use HTTPS to sign in. SA Chat requires a secure HTTPS connection.')
      return
    }
    const form = new FormData(event.currentTarget)
    authSubmittingRef.current = true
    setBusy(true); setDialogError('')
    try {
      const username = String(form.get('username') ?? '').trim()
      const password = String(form.get('password') ?? '')
      const rememberMe = form.get('rememberMe') === 'on'
      const matrixApi = await import('./matrixChat')
      const next = form.get('mode') === 'register'
        ? await matrixApi.registerMatrix(username, password, String(form.get('displayName') ?? ''), String(form.get('inviteToken') ?? ''), { rememberMe })
        : await matrixApi.signInMatrix(username, password, { rememberMe })
      setSession(next)
    } catch (error) { setDialogError(humanError(error)) }
    finally {
      authSubmittingRef.current = false
      setBusy(false)
    }
  }

  async function openRoom(room: sdk.Room) {
    if (room.getMyMembership() === 'invite') {
      if (!client) return
      setBusy(true)
      try { await client.joinRoom(room.roomId); activeRoomRef.current = room.roomId; setEditingMessage(null); setReplyingTo(null); setShowEmojiPicker(false); setDraft(''); setActiveId(room.roomId); setMobileView('chat'); setMessages([]); refreshRooms(client); notify('Invitation accepted.') }
      catch (error) { notify(humanError(error)) }
      finally { setBusy(false) }
      return
    }
    setActiveSection('chats')
    activeRoomRef.current = room.roomId
    setEditingMessage(null); setReplyingTo(null); setChatSearch(''); setShowChatSearch(false); setShowEmojiPicker(false); setDraft(''); setSelectedMessages([]); setSelectingMessages(false)
    setActiveId(room.roomId)
    setMobileView('chat')
    setUnreadByRoom((prev) => {
      if (!prev[room.roomId]) return prev
      const next = { ...prev }
      delete next[room.roomId]
      coordinatorRef.current?.broadcastUnreadCounts(next)
      return next
    })
    if (client) {
      const latestRemote = [...room.getLiveTimeline().getEvents()].reverse().find((ev) => ev.getSender() !== session?.userId && ev.getId() && !ev.getId()!.startsWith('~'))
      if (latestRemote && readReceiptsEnabledRef.current) {
        void client.sendReadReceipt(latestRemote).catch(() => undefined)
      }
    }
    void import('./matrixChat').then(({ roomMessages }) => setMessages(roomMessages(room, outboxRef.current)))
  }

  openRoomRef.current = openRoom

  async function requestNotificationPermissionFromUser(): Promise<NotificationPermission | 'unsupported'> {
    if (typeof Notification === 'undefined') {
      setBrowserNotificationPermission('unsupported')
      return 'unsupported'
    }
    if (Notification.permission === 'granted' || Notification.permission === 'denied') {
      setBrowserNotificationPermission(Notification.permission)
      return Notification.permission
    }
    try {
      const perm = await Notification.requestPermission()
      setBrowserNotificationPermission(perm)
      return perm
    } catch {
      const current = Notification.permission
      setBrowserNotificationPermission(current)
      return current
    }
  }

  async function handleEnableNotifications() {
    const perm = await requestNotificationPermissionFromUser()
    if (perm === 'granted') {
      updateNotificationPrefs((prev) => ({ ...prev, desktopEnabled: true }))
      notify('Native OS notifications enabled.')
    } else if (perm === 'denied') {
      updateNotificationPrefs((prev) => ({ ...prev, desktopEnabled: false, backgroundPushEnabled: false }))
      notify('Browser notification permission was blocked.')
    }
  }

  async function handleToggleOsNotifications(enabled: boolean) {
    if (!enabled) {
      updateNotificationPrefs((prev) => ({ ...prev, desktopEnabled: false }))
      return
    }
    const perm = await requestNotificationPermissionFromUser()
    updateNotificationPrefs((prev) => ({ ...prev, desktopEnabled: perm === 'granted' }))
  }

  async function handleToggleBackgroundPush(enabled: boolean) {
    if (pushToggleInFlightRef.current) return
    pushToggleInFlightRef.current = true
    const activeClient = client ?? socketClient.current
    const currentSession = sessionRef.current
    setPushBusy(true)
    try {
      if (!enabled) {
        updateNotificationPrefs((prev) => ({ ...prev, backgroundPushEnabled: false }))
        const swReadiness = await resolveActiveSwRegistration()
        await unregisterDeviceWebPush({
          client: activeClient,
          session: currentSession,
          appId: pushGatewayConfig.appId,
          registration: swReadiness.ok ? swReadiness.registration : null,
        })
        setPushStatus(pushGatewayConfig.enabled ? 'not_subscribed' : 'gateway_unconfigured')
        setPushDetail('Background push unregistered for this device.')
        return
      }

      const perm = await requestNotificationPermissionFromUser()
      if (perm !== 'granted') {
        updateNotificationPrefs((prev) => ({ ...prev, backgroundPushEnabled: false }))
        setPushStatus(perm === 'denied' ? 'permission_denied' : perm === 'unsupported' ? 'unsupported' : 'permission_required')
        if (perm === 'unsupported') {
          setPushDetail('Browser notification permission is unavailable in this environment.')
        }
        return
      }
      if (!activeClient || !currentSession) {
        setPushDetail('Sign in and wait for Matrix connection before enabling Web Push.')
        return
      }

      setPushStatus('subscribing')
      setPushDetail('')
      const swReadiness = await resolveActiveSwRegistration()
      if (!swReadiness.ok) {
        setPushStatus(swReadiness.reason === 'unsupported' ? 'unsupported' : 'error')
        setPushDetail(swReadiness.detail)
        updateNotificationPrefs((prev) => ({ ...prev, backgroundPushEnabled: false }))
        return
      }

      const result = await registerDeviceWebPush({
        client: activeClient,
        session: currentSession,
        deviceDisplayName: inferDevicePlatformLabel(),
        gateway: pushGatewayConfig,
        registration: swReadiness.registration,
        permission: perm,
      })
      setPushStatus(result.status)
      setPushDetail(result.detail)
      updateNotificationPrefs((prev) => ({ ...prev, backgroundPushEnabled: result.status === 'subscribed', desktopEnabled: true }))
    } catch (error) {
      setPushStatus('error')
      setPushDetail(`Push subscription failed (${formatServiceWorkerError(error)}).`)
      updateNotificationPrefs((prev) => ({ ...prev, backgroundPushEnabled: false }))
    } finally {
      pushToggleInFlightRef.current = false
      setPushBusy(false)
    }
  }

  async function handleTestOsNotification() {
    const perm = await requestNotificationPermissionFromUser()
    if (perm !== 'granted') {
      notify(perm === 'denied' ? 'Allow notifications in browser settings to test OS alerts.' : 'Grant notification permission first.')
      return
    }
    if (!notificationPrefs.desktopEnabled) {
      updateNotificationPrefs((prev) => ({ ...prev, desktopEnabled: true }))
    }
    const reg = await getActiveSwRegistration()
    if (notificationPrefs.soundEnabled) {
      playNotificationChime()
    }
    const result = await dispatchOsNotification(
      {
        title: 'SA Chat',
        body: 'Native OS notifications are active on this device.',
        eventId: `test-${Date.now()}`,
        kind: 'test',
        silent: !notificationPrefs.soundEnabled,
        renotify: true,
      },
      {
        permission: perm,
        serviceWorkerRegistration: reg,
      },
    )
    if (result.shown) {
      notify(`Test notification sent (${result.channel === 'service-worker' ? 'Service Worker' : 'Browser Notifications API'}).`)
    } else {
      notify(`Could not show OS notification (${result.reason || 'blocked'}).`)
    }
  }

  useEffect(() => {
    if (!client || !session || syncStatus !== 'connected' || tabRole !== 'leader') return
    if (pushToggleInFlightRef.current) return
    const storedMeta = loadStoredWebPushMeta(session)
    if (storedMeta && pushStatus === 'not_subscribed') {
      setPushStatus('subscribed')
    }
    if (!notificationPrefs.backgroundPushEnabled || browserNotificationPermission !== 'granted' || !pushGatewayConfig.enabled) {
      return
    }
    const key = `${sessionIdentityKey}|${pushGatewayConfig.vapidPublicKey}`
    if (pushSyncedKeyRef.current === key) return
    pushSyncedKeyRef.current = key
    void (async () => {
      const swReadiness = await resolveActiveSwRegistration()
      if (!swReadiness.ok) {
        setPushStatus(swReadiness.reason === 'unsupported' ? 'unsupported' : 'error')
        setPushDetail(swReadiness.detail)
        return
      }
      const res = await registerDeviceWebPush({
        client,
        session,
        deviceDisplayName: inferDevicePlatformLabel(),
        gateway: pushGatewayConfig,
        registration: swReadiness.registration,
        permission: browserNotificationPermission,
      })
      setPushStatus(res.status)
      setPushDetail(res.detail)
    })()
  }, [browserNotificationPermission, client, notificationPrefs.backgroundPushEnabled, pushGatewayConfig, pushStatus, resolveActiveSwRegistration, session, sessionIdentityKey, syncStatus, tabRole])

  async function handleAcceptInvitation(roomId: string) {
    if (!client || invitationBusyRoomId) return
    const room = client.getRoom(roomId) ?? rooms.find((item) => item.roomId === roomId)
    if (!room) {
      setInvitationError('That invitation is no longer available on this session.')
      return
    }
    setInvitationBusyRoomId(roomId)
    setInvitationError('')
    try {
      await acceptMatrixInvitation(client, room)
      setDismissedInvitations((items) => items.filter((item) => item.roomId !== roomId))
      refreshRooms(client)
      const joinedRoom = client.getRoom(roomId) ?? room
      setActiveSection('chats')
      activeRoomRef.current = roomId
      setActiveId(roomId)
      setMobileView('chat')
      setMessages([])
      void import('./matrixChat').then(({ roomMessages }) => setMessages(roomMessages(joinedRoom, outboxRef.current)))
      notify('Invitation accepted.')
    } catch (error) {
      const msg = humanError(error)
      setInvitationError(msg)
      notify(msg)
    } finally {
      setInvitationBusyRoomId(null)
    }
  }

  async function handleRejectInvitation(roomId: string) {
    if (!client || invitationBusyRoomId) return
    const room = client.getRoom(roomId) ?? rooms.find((item) => item.roomId === roomId)
    if (!room) return
    const pendingMeta = pendingInvitations.find((item) => item.roomId === roomId)
    setInvitationBusyRoomId(roomId)
    setInvitationError('')
    try {
      await rejectMatrixInvitation(client, room)
      refreshRooms(client)
      if (pendingMeta) {
        setDismissedInvitations((items) => [
          {
            roomId: pendingMeta.roomId,
            senderUserId: pendingMeta.senderUserId,
            senderName: pendingMeta.senderName,
            roomName: pendingMeta.roomName,
            isEncrypted: pendingMeta.isEncrypted,
            dismissedAt: Date.now(),
            status: 'rejected',
          },
          ...items.filter((item) => item.roomId !== roomId),
        ])
      }
      notify('Invitation declined.')
    } catch (error) {
      const msg = humanError(error)
      setInvitationError(msg)
      notify(msg)
    } finally {
      setInvitationBusyRoomId(null)
    }
  }

  async function handleDeleteInvitation(item: InvitationListItem) {
    if (!client || invitationBusyRoomId) return
    if (item.status === 'pending' && !window.confirm(`Decline and delete the invitation from ${item.senderName}?`)) {
      return
    }
    const room = client.getRoom(item.roomId) ?? rooms.find((entry) => entry.roomId === item.roomId)
    setInvitationBusyRoomId(item.roomId)
    setInvitationError('')
    try {
      await deleteMatrixInvitation(client, room, item.roomId)
      setDismissedInvitations((items) => items.filter((entry) => entry.roomId !== item.roomId))
      refreshRooms(client)
      notify('Invitation deleted.')
    } catch (error) {
      const msg = humanError(error)
      setInvitationError(msg)
      notify(msg)
    } finally {
      setInvitationBusyRoomId(null)
    }
  }

  async function findUser(event: FormEvent) {
    event.preventDefault()
    if (!client) return
    setBusy(true); setDialogError(''); setFoundUsers([])
    try {
      const { searchMatrixUsers } = await import('./matrixChat')
      const matches = await searchMatrixUsers(client, query)
      setFoundUsers(matches)
      if (!matches.length) setDialogError('No exact Matrix ID was found. Check the ID and ask the person to create an SA Chat account.')
    } catch (error) { setDialogError(humanError(error)) }
    finally { setBusy(false) }
  }

  async function startChat(contact: Contact) {
    if (!client) return
    setBusy(true); setDialogError('')
    try {
      const { createEncryptedDirectRoom } = await import('./matrixChat')
      const roomId = await createEncryptedDirectRoom(client, contact.user_id, contact.display_name || contact.user_id)
      refreshRooms(client)
      void verificationServiceRef.current?.refreshDevices()
      activeRoomRef.current = roomId
      setEditingMessage(null); setReplyingTo(null); setChatSearch(''); setShowChatSearch(false); setShowEmojiPicker(false); setDraft(''); setSelectedMessages([]); setSelectingMessages(false)
      setShowNewChat(false); setQuery(''); setFoundUsers([]); setActiveId(roomId); setMessages([])
      setMobileView('chat')
    } catch (error) { setDialogError(humanError(error)) }
    finally { setBusy(false) }
  }

  function removePendingImage(imageId: string) {
    setPendingImages((current) => {
      const target = current.find((item) => item.id === imageId)
      if (target) URL.revokeObjectURL(target.previewUrl)
      return current.filter((item) => item.id !== imageId)
    })
  }

  async function handleComposerPaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    if (!canSend || Boolean(editingMessage)) return
    const { files, unsupportedTypes, hasText } = extractClipboardImageFiles(event.clipboardData)
    if (files.length === 0) {
      if (unsupportedTypes.length > 0 && !hasText) {
        notify('Unsupported clipboard image format. Supported: PNG, JPEG, WebP.')
      }
      return
    }
    event.preventDefault()
    if (!window.crypto?.subtle) {
      notify('Encrypted attachments require HTTPS.')
      return
    }
    const { validateEncryptedAttachmentFile } = await import('./matrixChat')
    const added: PendingPastedImage[] = []
    for (const file of files) {
      try {
        validateEncryptedAttachmentFile(file)
      } catch (error) {
        notify(`${file.name}: ${humanError(error)}`)
        continue
      }
      const previewUrl = URL.createObjectURL(file)
      const id = createTransactionId()
      added.push({ id, file, previewUrl, width: null, height: null })
      void readImageDimensions(previewUrl).then((dims) => {
        if (!dims) return
        setPendingImages((current) =>
          current.map((item) => (item.id === id ? { ...item, width: dims.width, height: dims.height } : item)),
        )
      })
    }
    if (added.length > 0) {
      setPendingImages((current) => [...current, ...added])
    }
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault()
    const trimmed = draft.trim()
    const imagesToSend = pendingImages
    if (!client || !active || !session || !canSend || (!trimmed && imagesToSend.length === 0)) return
    if (editingMessage && !trimmed) return
    stopTyping(active.roomId)
    focusComposerAfterSend.current = true
    if (editingMessage) {
      if (sending) return
      setSending(true)
      try {
        const matrixApi = await import('./matrixChat')
        await matrixApi.editEncryptedText(client, active, editingMessage.id, trimmed)
        setEditingMessage(null)
        setReplyingTo(null)
        setDraft('')
        setShowEmojiPicker(false)
        notify('Message edited.')
      } catch (error) {
        notify(humanError(error))
      } finally {
        setSending(false)
      }
      return
    }

    if (imagesToSend.length > 0) {
      if (!window.crypto?.subtle) {
        notify('Encrypted attachments require HTTPS.')
        return
      }
      if (uploadingTxnId) return
      const { failedFiles } = await sendFiles(imagesToSend.map((item) => item.file))
      setPendingImages((current) => {
        const next: PendingPastedImage[] = []
        for (const item of current) {
          if (imagesToSend.some((sent) => sent.id === item.id) && !failedFiles.has(item.file)) {
            URL.revokeObjectURL(item.previewUrl)
          } else {
            next.push(item)
          }
        }
        return next
      })
      if (!trimmed) return
    }

    const txnId = createTransactionId()
    const replyTarget = replyingTo?.id
    const isOffline = syncStatus !== 'connected' || (typeof navigator !== 'undefined' && navigator.onLine === false)
    const pendingRecord: PersistedPendingMessage = {
      txnId,
      scopeKey: sessionScopeKey,
      roomId: active.roomId,
      sender: session.userId,
      body: trimmed,
      msgtype: 'm.text',
      ...(replyTarget ? { replyToEventId: replyTarget } : {}),
      createdAt: Date.now(),
      status: isOffline ? 'queued' : 'sending',
      retryable: true,
      ...(isOffline ? { errorMessage: 'Waiting for connection — will send encrypted automatically on reconnect.' } : {}),
    }

    setReplyingTo(null)
    setDraft('')
    setShowEmojiPicker(false)
    upsertOutboxItem(pendingRecord)
    refreshActiveTimeline(active)

    if (isOffline) {
      notify('Offline — encrypted message queued to send on reconnect.')
      return
    }

    try {
      const matrixApi = await import('./matrixChat')
      const response = await matrixApi.sendEncryptedText(client, active, trimmed, replyTarget, txnId)
      if (response && 'event_id' in response && response.event_id) {
        removeOutboxItem(txnId)
      }
      refreshActiveTimeline(active)
    } catch (error) {
      const retryable = isRetryableSendError(error)
      const message = sanitizeSendErrorMessage(error)
      upsertOutboxItem({
        ...pendingRecord,
        status: 'failed',
        retryable,
        errorMessage: message,
      })
      refreshActiveTimeline(active)
      notify(message)
    }
  }

  async function retryPendingMessage(message: ChatMessage) {
    if (!client || !active || !session || !message.txnId) return
    const txnId = message.txnId
    const existing = outboxRef.current.find((item) => item.txnId === txnId) ?? {
      txnId,
      scopeKey: sessionScopeKey,
      roomId: active.roomId,
      sender: session.userId,
      body: message.body,
      msgtype: message.kind || 'm.text',
      createdAt: message.timestamp,
      status: 'failed' as const,
      retryable: true,
      ...(message.pendingAttachment ? { pendingAttachment: message.pendingAttachment } : {}),
    }
    if (existing.pendingAttachment && !existing.uploadedFileContent) {
      const cachedFile = failedFilesRef.current.get(txnId)
      if (!cachedFile) {
        notify('Select the encrypted file again to retry uploading it.')
        return
      }
      upsertOutboxItem({ ...existing, status: 'sending', retryable: true, errorMessage: undefined })
      refreshActiveTimeline(active)
      try {
        const matrixApi = await import('./matrixChat')
        setUploadingTxnId(txnId)
        setUploadStatus(`Uploading ${cachedFile.name}…`)
        await matrixApi.sendEncryptedFile(client, active, cachedFile, {
          transactionId: txnId,
          onProgress: (loaded, total) => setUploadStatus(`Uploading ${cachedFile.name} · ${Math.round((loaded / total) * 100)}%`),
          onUploaded: (content) => {
            upsertOutboxItem({ ...existing, status: 'sending', uploadedFileContent: content, errorMessage: undefined })
          },
          refreshSession: refreshSessionFnRef.current ?? undefined,
        })
        failedFilesRef.current.delete(txnId)
        removeOutboxItem(txnId)
        refreshActiveTimeline(active)
        notify('Encrypted file sent.')
      } catch (error) {
        const aborted = error instanceof DOMException && error.name === 'AbortError'
        if (aborted) {
          removeOutboxItem(txnId)
        } else {
          upsertOutboxItem({ ...existing, status: 'failed', retryable: isRetryableSendError(error), errorMessage: sanitizeSendErrorMessage(error) })
        }
        refreshActiveTimeline(active)
      } finally {
        setUploadingTxnId((current) => current === txnId ? null : current)
        setUploadStatus('')
      }
      return
    }

    upsertOutboxItem({ ...existing, status: 'sending', errorMessage: undefined })
    refreshActiveTimeline(active)
    try {
      const matrixApi = await import('./matrixChat')
      const result = await matrixApi.resendOrSendPendingMessage(client, active, existing)
      if (result.alreadyConfirmed || result.event_id) {
        removeOutboxItem(txnId)
      }
      refreshActiveTimeline(active)
    } catch (error) {
      upsertOutboxItem({
        ...existing,
        status: 'failed',
        retryable: isRetryableSendError(error),
        errorMessage: sanitizeSendErrorMessage(error),
      })
      refreshActiveTimeline(active)
      notify(sanitizeSendErrorMessage(error))
    }
  }

  async function cancelPendingMessage(message: ChatMessage) {
    if (!client || !active) return
    const key = message.txnId || message.id
    const matrixApi = await import('./matrixChat')
    const outcome = matrixApi.cancelPendingOrUpload(client, active, key)
    if (!outcome.cancelled && outcome.reason === 'already_sending') {
      notify('This message is already being sent to the server.')
      return
    }
    if (message.txnId) removeOutboxItem(message.txnId)
    refreshActiveTimeline(active)
    notify('Pending message cancelled.')
  }

  function beginEdit(message: ChatMessage) {
    if (message.sender !== session?.userId || message.kind !== 'm.text') return
    setReplyingTo(null)
    setEditingMessage(message)
    setDraft(message.body)
    window.setTimeout(() => draftInput.current?.focus(), 0)
  }

  async function reactToMessage(message: ChatMessage, emoji: string) {
    if (!client || !active || !message.id || sending) return
    try {
      const { toggleMessageReaction } = await import('./matrixChat')
      await toggleMessageReaction(client, active, message.id, emoji)
      setRecentReactionEmojis((current) => [emoji, ...current.filter((item) => item !== emoji)].slice(0, 12))
    }
    catch (error) { notify(humanError(error)) }
  }

  function chooseQuickReactionEmoji(emoji: string) {
    if (reactionEditSlot === null) return
    setQuickReactionEmojis((current) => {
      if (reactionEditSlot < 0) return current.includes(emoji) || current.length >= 8 ? current : [...current, emoji]
      if (current.some((item, index) => item === emoji && index !== reactionEditSlot)) return current
      return current.map((item, index) => index === reactionEditSlot ? emoji : item)
    })
    setReactionEditSlot(null)
    setReactionSearch('')
  }

  async function deleteMessages(eventIds: string[]) {
    if (!client || !active || !eventIds.length) return
    const candidates = messages.filter((message) => eventIds.includes(message.id) && message.sender === session?.userId)
    if (!candidates.length) return
    setSending(true)
    try {
      const { redactOwnMessage } = await import('./matrixChat')
      const results = await Promise.allSettled(candidates.map((message) => redactOwnMessage(client, active, message.id)))
      const deleted = candidates.filter((_, index) => results[index].status === 'fulfilled').map((message) => message.id)
      if (deleted.length) setMessages((current) => current.filter((message) => !deleted.includes(message.id)))
      const failed = results.length - deleted.length
      notify(failed ? `${deleted.length} deleted; ${failed} could not be deleted.` : `${deleted.length} message${deleted.length === 1 ? '' : 's'} deleted.`)
      setSelectedMessages((current) => current.filter((id) => !deleted.includes(id)))
      if (!failed) { setSelectingMessages(false); setSelectedMessages([]) }
    } finally { setSending(false) }
  }

  async function removeEmptyRoom() {
    if (!client || !session || !emptyRoomToRemove || emptyRoomRemoveBusy) return
    const targetRoom = emptyRoomToRemove
    setEmptyRoomRemoveBusy(true)
    setEmptyRoomRemoveError('')
    try {
      await removeEmptyMatrixRoom(client, targetRoom, targetRoom.roomId, session.userId)
      if (activeRoomRef.current === targetRoom.roomId) {
        activeRoomRef.current = ''
        setActiveId('')
        setMessages([])
        setEditingMessage(null)
        setDraft('')
        setSelectedMessages([])
        setSelectingMessages(false)
        setMobileView('chats')
      }
      setEmptyRoomToRemove(null)
      refreshRooms(client)
      notify('Empty room removed from your chats.')
    } catch (error) {
      setEmptyRoomRemoveError(humanError(error))
    } finally {
      setEmptyRoomRemoveBusy(false)
    }
  }

  async function removeChat() {
    if (!client || !active) return
    setBusy(true)
    try {
      const { removeDirectConversation } = await import('./matrixChat')
      await removeDirectConversation(client, active)
      setConfirmDeleteChat(false)
      setEditingMessage(null); setDraft(''); setSelectedMessages([]); setSelectingMessages(false)
      activeRoomRef.current = ''
      setActiveId(''); setMessages([]); setMobileView('chats')
      refreshRooms(client)
      notify('Chat removed from your account. The other person may still have it.')
    } catch (error) { notify(humanError(error)) }
    finally { setBusy(false) }
  }

  async function exportRoomKeys() {
    if (!client) return
    setBusy(true); setKeyRecoveryStatus('Preparing encrypted key export…')
    try {
      const { exportEncryptedRoomKeys } = await import('./matrixChat')
      const content = await exportEncryptedRoomKeys(client, keyPassphrase)
      const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url; link.download = `sa-chat-room-keys-${new Date().toISOString().slice(0, 10)}.json`; link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
      setKeyRecoveryStatus('Encrypted key export downloaded. Keep the file and passphrase private.')
    } catch (error) { setKeyRecoveryStatus(humanError(error)) }
    finally { setBusy(false) }
  }

  async function importRoomKeyFile(file?: File) {
    if (!file || !client) return
    setBusy(true); setKeyRecoveryStatus('Importing and checking encrypted room keys…')
    try {
      const { importEncryptedRoomKeys, roomMessages } = await import('./matrixChat')
      const count = await importEncryptedRoomKeys(client, await file.text(), keyPassphrase)
      if (active) setMessages(roomMessages(active, outboxRef.current))
      setKeyRecoveryStatus(`Imported ${count} room keys. Messages this device can recover should now decrypt.`)
      if (keyImportInput.current) keyImportInput.current.value = ''
    } catch (error) { setKeyRecoveryStatus(humanError(error)) }
    finally { setBusy(false); if (keyImportInput.current) keyImportInput.current.value = '' }
  }

  function openFilePicker(accept: string) {
    const input = fileInput.current
    if (!input) return
    input.accept = accept
    input.click()
  }

  async function sendFiles(fileList?: FileList | File[] | null): Promise<{ uploaded: number; failed: number; failedFiles: Set<File> }> {
    const files = Array.from(fileList ?? [])
    const failedFiles = new Set<File>()
    if (!files.length || !client || !active || !session || !canSend || uploadingTxnId) {
      for (const file of files) failedFiles.add(file)
      return { uploaded: 0, failed: files.length, failedFiles }
    }
    let uploaded = 0
    const failures: string[] = []
    try {
      const { sendEncryptedFile, validateEncryptedAttachmentFile } = await import('./matrixChat')
      for (const [index, file] of files.entries()) {
        try {
          validateEncryptedAttachmentFile(file)
        } catch (validationError) {
          failedFiles.add(file)
          failures.push(`${file.name}: ${humanError(validationError)}`)
          continue
        }
        const txnId = createTransactionId()
        failedFilesRef.current.set(txnId, file)
        const pendingItem: PersistedPendingMessage = {
          txnId,
          scopeKey: sessionScopeKey,
          roomId: active.roomId,
          sender: session.userId,
          body: file.name,
          msgtype: file.type.startsWith('image/') ? 'm.image' : file.type.startsWith('video/') ? 'm.video' : file.type.startsWith('audio/') ? 'm.audio' : 'm.file',
          createdAt: Date.now(),
          status: syncStatus !== 'connected' ? 'queued' : 'sending',
          retryable: true,
          pendingAttachment: {
            name: file.name,
            mimetype: file.type || 'application/octet-stream',
            size: file.size,
          },
          ...(syncStatus !== 'connected' ? { errorMessage: 'Offline — file queued to encrypt and upload on reconnect.' } : {}),
        }
        upsertOutboxItem(pendingItem)
        refreshActiveTimeline(active)
        if (syncStatus !== 'connected') {
          failedFiles.add(file)
          failures.push(`${file.name}: Queued while offline.`)
          continue
        }
        setUploadingTxnId(txnId)
        setUploadStatus(`Encrypting ${file.name} (${index + 1}/${files.length})…`)
        try {
          await sendEncryptedFile(client, active, file, {
            transactionId: txnId,
            onProgress: (loaded, total) => {
              setUploadStatus(`Uploading ${file.name} (${index + 1}/${files.length}) · ${Math.round((loaded / total) * 100)}%`)
            },
            onUploaded: (content) => {
              upsertOutboxItem({ ...pendingItem, status: 'sending', uploadedFileContent: content, errorMessage: undefined })
            },
            refreshSession: refreshSessionFnRef.current ?? undefined,
          })
          failedFilesRef.current.delete(txnId)
          removeOutboxItem(txnId)
          refreshActiveTimeline(active)
          uploaded += 1
        } catch (error) {
          failedFiles.add(file)
          const aborted = error instanceof DOMException && error.name === 'AbortError'
          if (aborted) {
            removeOutboxItem(txnId)
            failures.push(`${file.name}: Upload cancelled.`)
          } else {
            const msg = sanitizeSendErrorMessage(error)
            upsertOutboxItem({
              ...pendingItem,
              status: 'failed',
              retryable: isRetryableSendError(error),
              errorMessage: msg,
            })
            failures.push(`${file.name}: ${msg}`)
          }
          refreshActiveTimeline(active)
        } finally {
          setUploadingTxnId(null)
          setUploadStatus('')
        }
      }
      if (failures.length) notify(`${uploaded} of ${files.length} uploaded. ${failures[0]}`)
      else notify(`${uploaded} encrypted file${uploaded === 1 ? '' : 's'} sent.`)
      return { uploaded, failed: failures.length, failedFiles }
    } catch (error) {
      for (const file of files) failedFiles.add(file)
      notify(humanError(error))
      return { uploaded, failed: Math.max(1, failures.length), failedFiles }
    }
    finally { setUploadingTxnId(null); setUploadStatus(''); if (fileInput.current) fileInput.current.value = '' }
  }

  async function cancelActiveUpload() {
    if (!client || !active || !uploadingTxnId) return
    const { cancelPendingOrUpload } = await import('./matrixChat')
    cancelPendingOrUpload(client, active, uploadingTxnId)
    removeOutboxItem(uploadingTxnId)
    setUploadingTxnId(null)
    setUploadStatus('')
    refreshActiveTimeline(active)
    notify('Encrypted upload cancelled.')
  }

  async function loadEarlierMessages() {
    if (!client || !active || loadingEarlier) return
    const timeline = timelineRef.current
    if (timeline) preserveTimelinePosition.current = { top: timeline.scrollTop, height: timeline.scrollHeight }
    setLoadingEarlier(true)
    try {
      const room = active
      await client.scrollback(room, 40)
      const { roomMessages } = await import('./matrixChat')
      setMessages(roomMessages(room, outboxRef.current))
    } catch (error) { notify(humanError(error)) }
    finally { setLoadingEarlier(false) }
  }

  async function decryptAttachmentToCache(
    message: ChatMessage,
    options: { autoDownload?: boolean; silentError?: boolean } = {},
  ) {
    if (!message.attachment) return
    if (downloads[message.id]) {
      if (options.autoDownload) {
        const link = document.createElement('a'); link.href = downloads[message.id]; link.download = message.body; link.click()
      }
      return
    }
    if (!client || !session || downloadingIds[message.id]) return
    const controller = new AbortController()
    downloadAbortControllers.current.set(message.id, controller)
    setDownloadingIds((current) => ({ ...current, [message.id]: true }))
    setDownloadErrors((current) => {
      if (!(message.id in current)) return current
      const next = { ...current }
      delete next[message.id]
      return next
    })
    try {
      const { decryptRoomAttachment } = await import('./matrixChat')
      const url = await decryptRoomAttachment(client, session, message.attachment, {
        abortSignal: controller.signal,
        refreshSession: refreshSessionFnRef.current ?? undefined,
      })
      downloadUrls.current.add(url)
      setDownloads((previous) => ({ ...previous, [message.id]: url }))
      if (options.autoDownload) {
        const link = document.createElement('a'); link.href = url; link.download = message.body; link.click()
      }
    } catch (error) {
      const aborted = error instanceof DOMException && error.name === 'AbortError'
      const msg = aborted ? 'Download cancelled.' : humanError(error)
      if (!aborted) setDownloadErrors((current) => ({ ...current, [message.id]: msg }))
      if (!options.silentError) notify(msg)
    } finally {
      downloadAbortControllers.current.delete(message.id)
      setDownloadingIds((current) => {
        const next = { ...current }
        delete next[message.id]
        return next
      })
    }
  }

  async function downloadFile(message: ChatMessage) {
    autoDecryptAttemptedRef.current.delete(message.id)
    await decryptAttachmentToCache(message, { autoDownload: message.kind !== 'm.image' || Boolean(downloads[message.id]) })
  }

  function cancelDownloadFile(messageId: string) {
    const controller = downloadAbortControllers.current.get(messageId)
    if (controller) {
      controller.abort(new DOMException('Download cancelled by user.', 'AbortError'))
    }
  }

  async function logout() {
    if (loggingOutRef.current) return
    loggingOutRef.current = true
    const current = client ?? socketClient.current
    if (current) loggedOutClientsRef.current.add(current)
    const currentSession = sessionRef.current
    const currentCoordinator = coordinatorRef.current
    setBusy(true)
    try {
      const matrixApi = await import('./matrixChat')
      if (current) {
        const reg = await getActiveSwRegistration()
        if (currentSession) {
          await unregisterDeviceWebPush({
            client: current,
            session: currentSession,
            appId: pushGatewayConfig.appId,
            registration: reg,
          }).catch(() => undefined)
          void postToServiceWorker({ type: 'SA_CHAT_CLEAR_PREFS' })
        }
        const result = await matrixApi.signOutMatrix(current, currentSession, {
          coordinator: currentCoordinator ?? undefined,
          clearScheduledMessages: true,
        })
        if (result.warnings.length) notify(result.warnings[0])
      } else {
        if (currentSession) {
          const reg = await getActiveSwRegistration()
          await unregisterDeviceWebPush({
            client: null,
            session: currentSession,
            appId: pushGatewayConfig.appId,
            registration: reg,
          }).catch(() => undefined)
          void postToServiceWorker({ type: 'SA_CHAT_CLEAR_PREFS' })
        }
        await matrixApi.clearLocalSessionState(null, currentSession, {
          clearScheduledMessages: true,
          clearDeviceId: false,
          clearCryptoStore: false,
          clearRememberedDevice: false,
        })
        currentCoordinator?.broadcastSessionTerminated('Signed out in another tab.', { preserveCryptoStore: true })
        currentCoordinator?.dispose()
      }
    } finally {
      coordinatorRef.current = null
      clearInsecureLanTestMode()
      setInsecureTestMode(false)
      resetWorkspace()
      setSession(null)
      setAuthReady(true)
      setBusy(false)
      loggingOutRef.current = false
    }
  }

  const joinedRooms = useMemo(() => rooms.filter((room) => room.getMyMembership() === 'join' && roomTitle(room, session?.userId ?? '').toLowerCase().includes(filter.toLowerCase())), [rooms, session?.userId, filter])
  const availableVerificationContacts = useMemo(() => {
    if (!session?.userId) return []
    const contacts: Array<{ userId: string; roomId: string; displayName: string }> = []
    for (const room of rooms) {
      if (room.getMyMembership() !== 'join' || !room.hasEncryptionStateEvent()) continue
      const peer = room.getJoinedMembers().find((member) => member.userId !== session.userId)
      if (!peer) continue
      contacts.push({
        userId: peer.userId,
        roomId: room.roomId,
        displayName: roomTitle(room, session.userId),
      })
    }
    return contacts
  }, [rooms, session?.userId])
  const pendingInvitations = useMemo(() => session?.userId ? derivePendingInvitations(rooms, session.userId) : [], [rooms, session?.userId])
  const invitationItems = useMemo<InvitationListItem[]>(() => [
    ...pendingInvitations,
    ...dismissedInvitations.filter((item) => !pendingInvitations.some((pending) => pending.roomId === item.roomId)),
  ], [pendingInvitations, dismissedInvitations])
  const peerJoined = Boolean(active?.getJoinedMembers().some((member) => member.userId !== session?.userId))
  const cryptoAvailable = Boolean(cryptoReady || (syncStatus === 'offline' && tabRole === 'leader' && Boolean(client?.getCrypto())))
  const canSend = Boolean(isSecureOrTestContext() && cryptoAvailable && active?.hasEncryptionStateEvent() && peerJoined)
  const visibleMessages = chatSearch.trim() ? messages.filter((message) => `${message.body} ${message.replyTo?.body ?? ''}`.toLowerCase().includes(chatSearch.trim().toLowerCase())) : messages

  const lockAccountKey = session ? deviceLockAccountKey(session.homeserver, session.userId) : ''
  const isDeviceLocked = Boolean(session && deviceLockRecord?.enabled && (deviceLockRecord.locked || tabDeviceLocked))

  const persistTabLocked = useCallback((homeserver: string, userId: string, locked: boolean) => {
    setTabDeviceLocked(locked)
    try {
      const k = `sa-chat.tab-locked.${deviceLockAccountKey(homeserver, userId)}`
      if (locked) sessionStorage.setItem(k, '1')
      else sessionStorage.removeItem(k)
    } catch {}
  }, [])

  // Keep account-scoped device lock state synchronized across account switches and sibling tabs.
  // Locking propagates fail-closed to ALL tabs; unlocking applies ONLY to the tab where the PIN is entered.
  useEffect(() => {
    if (!session) {
      setDeviceLockRecord(null)
      setTabDeviceLocked(false)
      setDeviceLockError('')
      setShowLockSetupModal(false)
      setShowLeaveDeviceModal(false)
      return
    }
    const loaded = loadDeviceLockRecord(session.homeserver, session.userId)
    setDeviceLockRecord(loaded)
    let tabFlag = false
    try {
      tabFlag = sessionStorage.getItem(`sa-chat.tab-locked.${deviceLockAccountKey(session.homeserver, session.userId)}`) === '1'
    } catch {}
    setTabDeviceLocked(Boolean(loaded?.enabled && (loaded.locked || tabFlag)))
    setDeviceLockError('')
    const currentKey = deviceLockAccountKey(session.homeserver, session.userId)

    const channel = createDeviceLockChannel((msg) => {
      if (msg.accountKey !== currentKey) return
      if (msg.type === 'activity') {
        lastActivityRef.current = Math.max(lastActivityRef.current, msg.at)
        return
      }
      if (msg.type === 'lock') {
        persistTabLocked(session.homeserver, session.userId, true)
        setDeviceLockRecord(loadDeviceLockRecord(session.homeserver, session.userId))
        return
      }
      if (msg.type === 'unlock') {
        // Never auto-unlock another tab — only sync metadata (cooldown/config).
        const latest = loadDeviceLockRecord(session.homeserver, session.userId)
        setDeviceLockRecord(latest)
        return
      }
      setDeviceLockRecord(loadDeviceLockRecord(session.homeserver, session.userId))
    })
    lockChannelRef.current = channel as unknown as typeof lockChannelRef.current

    const onStorage = (event: StorageEvent) => {
      if (event.key !== deviceLockStorageKey(session.homeserver, session.userId)) return
      const latest = loadDeviceLockRecord(session.homeserver, session.userId)
      if (latest?.enabled && latest.locked) {
        persistTabLocked(session.homeserver, session.userId, true)
      }
      setDeviceLockRecord(latest)
    }
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('storage', onStorage)
      channel.close()
      lockChannelRef.current = null
    }
  }, [persistTabLocked, session?.homeserver, session?.userId])

  const triggerDeviceLock = useCallback(() => {
    const currentSession = sessionRef.current
    if (!currentSession) return
    const existing = loadDeviceLockRecord(currentSession.homeserver, currentSession.userId)
    if (!existing || !existing.enabled) {
      setLockSetupMode('enable')
      setLockAfterSetupSave(true)
      setShowAccount(false)
      setShowLeaveDeviceModal(false)
      setShowLockSetupModal(true)
      return
    }
    const updated = setDeviceLockState({
      homeserver: currentSession.homeserver,
      userId: currentSession.userId,
      locked: true,
    })
    if (updated) {
      persistTabLocked(currentSession.homeserver, currentSession.userId, true)
      setDeviceLockRecord(updated)
      setDeviceLockError('')
      setShowAccount(false)
      setShowLeaveDeviceModal(false)
      lockChannelRef.current?.post({
        type: 'lock',
        accountKey: updated.accountKey,
        fromTabId: lockTabIdRef.current,
        lockedAt: updated.lockedAt ?? Date.now(),
      })
    }
  }, [persistTabLocked])

  // Inactivity & immediate visibility auto-lock timer
  useEffect(() => {
    if (!session || !deviceLockRecord?.enabled || deviceLockRecord.locked) return
    const timeoutMs = autoLockTimeoutToMs(deviceLockRecord.autoLockTimeout)
    if (timeoutMs === null) return

    let lastBroadcast = 0
    const recordActivity = () => {
      const now = Date.now()
      lastActivityRef.current = now
      if (now - lastBroadcast > 10_000) {
        lastBroadcast = now
        lockChannelRef.current?.post({
          type: 'activity',
          accountKey: lockAccountKey,
          fromTabId: lockTabIdRef.current,
          at: now,
        })
      }
    }

    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && timeoutMs === 0) {
        triggerDeviceLock()
      }
    }

    const interval = timeoutMs > 0
      ? window.setInterval(() => {
          if (Date.now() - lastActivityRef.current >= timeoutMs) {
            triggerDeviceLock()
          }
        }, Math.min(15_000, Math.max(1_000, Math.floor(timeoutMs / 4))))
      : null

    lastActivityRef.current = Date.now()
    window.addEventListener('pointerdown', recordActivity, { passive: true })
    window.addEventListener('keydown', recordActivity, { passive: true })
    window.addEventListener('focus', recordActivity)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      if (interval !== null) window.clearInterval(interval)
      window.removeEventListener('pointerdown', recordActivity)
      window.removeEventListener('keydown', recordActivity)
      window.removeEventListener('focus', recordActivity)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [deviceLockRecord?.autoLockTimeout, deviceLockRecord?.enabled, deviceLockRecord?.locked, lockAccountKey, session, triggerDeviceLock])

  async function handleUnlockDevice(pin: string) {
    const currentSession = sessionRef.current
    if (!currentSession) return
    setDeviceLockBusy(true)
    setDeviceLockError('')
    try {
      const res = await verifyAndUnlockDeviceLock({
        homeserver: currentSession.homeserver,
        userId: currentSession.userId,
        pin,
      })
      if (!res.ok) {
        setDeviceLockError(res.detail)
        setDeviceLockRecord(loadDeviceLockRecord(currentSession.homeserver, currentSession.userId))
        return
      }
      lastActivityRef.current = Date.now()
      persistTabLocked(currentSession.homeserver, currentSession.userId, false)
      setDeviceLockRecord(res.record)
      setDeviceLockError('')
      lockChannelRef.current?.post({
        type: 'unlock',
        accountKey: res.record.accountKey,
        fromTabId: lockTabIdRef.current,
        unlockedAt: Date.now(),
      })
    } finally {
      setDeviceLockBusy(false)
    }
  }

  async function handleSaveLockSetup(pin: string, timeout: AutoLockTimeoutOption, lockNow: boolean) {
    const currentSession = sessionRef.current
    if (!currentSession) return
    setDeviceLockBusy(true)
    try {
      let record = await configureDeviceLock({
        homeserver: currentSession.homeserver,
        userId: currentSession.userId,
        pin,
        autoLockTimeout: timeout,
      })
      if (lockNow) {
        record = setDeviceLockState({
          homeserver: currentSession.homeserver,
          userId: currentSession.userId,
          locked: true,
        }) ?? record
        persistTabLocked(currentSession.homeserver, currentSession.userId, true)
      }
      setDeviceLockRecord(record)
      setShowLockSetupModal(false)
      setLockAfterSetupSave(false)
      setDeviceLockError('')
      lockChannelRef.current?.post({
        type: lockNow ? 'lock' : 'config-updated',
        accountKey: record.accountKey,
        fromTabId: lockTabIdRef.current,
        updatedAt: record.updatedAt,
      })
      if (!lockNow) notify('Local device lock updated.')
    } finally {
      setDeviceLockBusy(false)
    }
  }

  async function handleHardLogoutClearingLock() {
    const currentSession = sessionRef.current
    if (currentSession) {
      persistTabLocked(currentSession.homeserver, currentSession.userId, false)
      clearDeviceLockRecord(currentSession.homeserver, currentSession.userId)
      setDeviceLockRecord(null)
    }
    setShowLeaveDeviceModal(false)
    setShowAccount(false)
    await logout()
  }

  const pwaUpdateNotice = (
    <PwaUpdateNotice
      state={pwaUpdateState}
      onUpdateNow={() => { pwaUpdateControllerRef.current?.activateUpdate() }}
      onLater={() => { pwaUpdateControllerRef.current?.dismissUpdate() }}
      onRetry={() => { pwaUpdateControllerRef.current?.retryUpdate() }}
    />
  )

  if (!session) return <><AuthScreen busy={busy} error={dialogError} testModeEnabled={insecureTestMode} canEnableTestMode={!window.isSecureContext && isInsecureLanTestModeSupported() && isPrivateLanHost()} onEnableTestMode={() => { if (isInsecureLanTestModeEnabled()) { clearInsecureLanTestMode(); setInsecureTestMode(false); setDialogError(''); return }; const enabled = enableInsecureLanTestMode(); setInsecureTestMode(enabled); setDialogError(enabled ? '' : 'Testing mode could not be enabled for this address.') }} onSubmit={authenticate}/>{pwaUpdateNotice}</>
  if (isDeviceLocked) {
    return (
      <>
        <DeviceUnlockScreen
          userId={session.userId}
          deviceId={session.deviceId}
          busy={deviceLockBusy}
          error={deviceLockError}
          onUnlock={handleUnlockDevice}
          onForgotPinRevokeSignOut={() => void handleHardLogoutClearingLock()}
        />
        {pwaUpdateNotice}
      </>
    )
  }
  if (!authReady) {
    return (
      <DynamicLoadingScreen
        themeId={loadingThemeId}
        stage={startupStage}
        errorMessage={startupError}
        onRetry={() => {
          setStartupError('')
          setStartupStage('initializing')
          setStartupRetryToken((count) => count + 1)
        }}
        onSignOut={() => void logout()}
      />
    )
  }

  return <main className="app-shell">
    <aside className={`sidebar ${mobileView === 'chat' ? 'mobile-hidden' : ''}`}>
      <div className="brand-row"><div className="brand-mark">S</div><div><div className="brand-name">SA Chat</div><div className="brand-caption">Private conversations</div></div><button type="button" className={`verification-header-button sidebar-verification-button ${activeVerificationCount > 0 ? 'has-incoming' : ''}`} aria-label={pendingIncomingVerificationCount > 0 ? `Device verification (${pendingIncomingVerificationCount} incoming request${pendingIncomingVerificationCount === 1 ? '' : 's'})` : activeVerificationCount > 0 ? `Device verification (${activeVerificationCount} active)` : 'Device verification and trust'} title="Device verification and trust" onClick={() => { setVerificationInitialTab(activeVerificationCount > 0 ? 'requests' : 'devices'); setShowVerificationDialog(true); verificationServiceRef.current?.reconcileInProgressRequests(); void verificationServiceRef.current?.refreshDevices(); void refreshSecuritySetupStatus() }}><ShieldCheck size={16} color={activeVerificationCount > 0 ? '#96bb8b' : '#a1a1aa'}/>{pendingIncomingVerificationCount > 0 && <span className="verification-header-badge" aria-hidden="true">{pendingIncomingVerificationCount}</span>}</button><GlassButton material="clear" size="sm" className="icon-btn brand-menu header-glass-button" title="Start a chat" aria-label="Start a chat" onClick={() => { setShowNewChat(true); setDialogError('') }}><Plus size={18}/></GlassButton></div>
      {activeVerificationCount > 0 && !showVerificationDialog && (
        <button
          type="button"
          className="verification-active-banner"
          onClick={() => {
            setVerificationInitialTab('requests')
            setShowVerificationDialog(true)
            verificationServiceRef.current?.reconcileInProgressRequests()
            void verificationServiceRef.current?.refreshDevices()
            void refreshSecuritySetupStatus()
          }}
        >
          <ShieldCheck size={16}/>
          <span>
            <strong>{pendingIncomingVerificationCount > 0 ? `${pendingIncomingVerificationCount} incoming verification request${pendingIncomingVerificationCount === 1 ? '' : 's'}` : 'Verification in progress'}</strong>
            <small>Tap to open and continue verifying</small>
          </span>
        </button>
      )}
      <label className="search-box"><Search size={15}/><input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Search conversations"/></label>
      <div className="sidebar-section-nav" role="tablist" aria-label="Workspace sections">
        <button type="button" role="tab" aria-selected={activeSection === 'chats'} className={`sidebar-nav-tab ${activeSection === 'chats' ? 'is-active' : ''}`} onClick={() => setActiveSection('chats')}><MessageCircle size={14}/><span>Chats</span></button>
        <button type="button" role="tab" aria-selected={activeSection === 'invitations'} className={`sidebar-nav-tab ${activeSection === 'invitations' ? 'is-active' : ''}`} onClick={() => { setActiveSection('invitations'); setMobileView('chat') }}><Inbox size={14}/><span>Invitations</span>{pendingInvitations.length > 0 && <span className="nav-badge" aria-label={`${pendingInvitations.length} pending invitations`}>{pendingInvitations.length}</span>}</button>
      </div>
      <div className="list-heading"><span>CHATS</span><button className="filter-btn" onClick={() => setShowNewChat(true)}>New chat</button></div>
      <nav className="conversation-list" aria-label="Conversations">
        {joinedRooms.map((room) => {
          const title = roomTitle(room, session.userId)
          const isActive = activeSection === 'chats' && room.roomId === activeId
          const emptyEligible = isEmptyRoomEligibleForRemoval(room, session.userId)
          const menuOpen = roomMenuRoomId === room.roomId
          const unreadCount = unreadByRoom[room.roomId] ?? 0
          const muted = isRoomMuted(notificationPrefs, room.roomId)
          return <div key={room.roomId} className={`conversation-row ${isActive ? 'conversation-active' : ''}`}>
            <button type="button" className="conversation" onClick={() => { setRoomMenuRoomId(null); void openRoom(room) }}><Avatar name={title}/><span className="conversation-copy"><span className="conversation-first"><strong>{title}</strong><span className="conversation-meta-right">{muted && <BellOff size={12} className="conversation-muted-icon" aria-label="Muted"/>}<time>{room.getLastActiveTimestamp() ? new Date(room.getLastActiveTimestamp()).toLocaleDateString() : ''}</time></span></span><span className="conversation-second"><span>{room.hasEncryptionStateEvent() ? 'End-to-end encrypted' : 'Unencrypted room · sending blocked'}</span>{unreadCount > 0 && !muted && <span className="conversation-unread-badge" aria-label={`${unreadCount} unread messages`}>{formatUnreadBadge(unreadCount)}</span>}</span></span></button>
            {emptyEligible && <div className="conversation-menu-wrap" onMouseDown={(event) => event.stopPropagation()}>
              <button type="button" className="conversation-more-btn" aria-label={`Room options for ${title}`} aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setRoomMenuRoomId((current) => current === room.roomId ? null : room.roomId)}><MoreVertical size={15}/></button>
              {menuOpen && <div className="conversation-more-menu" role="menu" aria-label="Room actions">
                <button type="button" role="menuitem" className="conversation-more-danger" onClick={() => { setRoomMenuRoomId(null); setEmptyRoomRemoveError(''); setEmptyRoomToRemove(room) }}><Trash2 size={14}/> Remove from chats</button>
              </div>}
            </div>}
          </div>
        })}
        {!joinedRooms.length && <div className="empty-search">{syncStatus === 'connected' ? (filter.trim() ? 'No matching conversations.' : <>No conversations yet.<button className="empty-new-chat" onClick={() => setShowNewChat(true)}>Find someone to chat with</button></>) : syncError || 'Loading conversations from the homeserver…'}</div>}
      </nav>
      <button className="account-row" onClick={() => setShowAccount(true)}><div className="avatar avatar-self">{initials(session.userId)}</div><span><strong>{session.userId}</strong><small>Account · key recovery</small></span><LockKeyhole size={16}/></button>
    </aside>

    <section className={`chat-panel ${mobileView === 'chats' ? 'mobile-hidden' : ''}`}>
      {active && messages.some((message) => message.body.includes('Unable to decrypt: DecryptionError')) && <div className="key-recovery-alert" role="status"><div className="key-recovery-alert-copy"><strong>{backupSnapshot?.state === 'not_configured' ? 'No encrypted message-key backup is available for this account.' : backupSnapshot?.state === 'uploading_keys' || backupSnapshot?.state === 'setting_up' ? 'Encrypted room keys are uploading from backup…' : backupSnapshot?.state === 'untrusted' ? 'Your server key backup requires verification.' : 'Some messages need encrypted room keys to decrypt on this device.'}</strong><small>{backupSnapshot?.state === 'not_configured' ? 'Restore keys from a device that already has them, or set up backup on that device first.' : 'Restore your encrypted chat history using your recovery key, recovery passphrase, or another trusted device.'}</small></div><div className="key-recovery-alert-actions"><button type="button" onClick={() => { setKeyRecoveryStatus(''); setRecoveryModalTab('recovery_key'); setShowKeyRecovery(true) }}>Recover with recovery key</button><button type="button" onClick={() => { setKeyRecoveryStatus(''); setRecoveryModalTab('passphrase'); setShowKeyRecovery(true) }}>Recover with passphrase</button><button type="button" onClick={() => { setShowVerificationDialog(true); void verificationServiceRef.current?.refreshDevices(); void refreshSecuritySetupStatus() }}>Verify another device</button></div></div>}
      <header className="chat-header"><button className="mobile-back-btn" aria-label="Back to chats" onClick={() => { activeRoomRef.current = ''; setActiveId(''); setMessages([]); setActiveSection('chats'); setMobileView('chats') }}><ArrowLeft size={20}/></button>{activeSection === 'invitations' ? <div><h1>Invitations</h1><div className="presence">{pendingInvitations.length} pending</div></div> : active ? <div className="contact-heading"><Avatar name={roomTitle(active, session.userId)}/><div><h1>{roomTitle(active, session.userId)}</h1><div className="presence"><i className={syncStatus === 'connected' ? 'is-online' : ''}/>{syncStatus === 'connected' ? 'Connected' : syncStatus === 'starting' ? 'Connecting…' : 'Reconnecting…'}</div></div></div> : <div><h1>SA Chat</h1><div className="presence">Start a direct conversation</div></div>}<div className="header-actions"><button type="button" className={`verification-header-button ${activeVerificationCount > 0 ? 'has-incoming' : ''}`} aria-label={pendingIncomingVerificationCount > 0 ? `Security and verification (${pendingIncomingVerificationCount} incoming request${pendingIncomingVerificationCount === 1 ? '' : 's'})` : activeVerificationCount > 0 ? `Security and verification (${activeVerificationCount} active)` : 'Security and verification'} title={pendingIncomingVerificationCount > 0 ? `${pendingIncomingVerificationCount} incoming verification request${pendingIncomingVerificationCount === 1 ? '' : 's'}` : 'Security and verification'} onClick={() => { setVerificationInitialTab(activeVerificationCount > 0 ? 'requests' : active && peerJoined ? 'contact' : 'devices'); setShowVerificationDialog(true); verificationServiceRef.current?.reconcileInProgressRequests(); void verificationServiceRef.current?.refreshDevices(); void refreshSecuritySetupStatus() }}><ShieldCheck size={16} color={activeVerificationCount > 0 ? '#96bb8b' : active?.hasEncryptionStateEvent() ? '#748c68' : '#bc8854'}/>{pendingIncomingVerificationCount > 0 && <span className="verification-header-badge" aria-hidden="true">{pendingIncomingVerificationCount}</span>}</button>{activeSection === 'chats' && active && <>
  <OverflowMenu
    triggerLabel="Conversation options"
    menuLabel="Conversation actions"
    triggerClassName="chat-header-overflow-menu"
    items={[
      {
        id: 'mute',
        label: isRoomMuted(notificationPrefs, active.roomId) ? 'Unmute notifications' : 'Notifications / Mute',
        icon: isRoomMuted(notificationPrefs, active.roomId) ? <Bell size={16}/> : <BellOff size={16}/>,
        onSelect: () => {
          const willMute = !isRoomMuted(notificationPrefs, active.roomId)
          updateNotificationPrefs((prev) => toggleRoomMuted(prev, active.roomId))
          notify(willMute ? 'Conversation muted.' : 'Conversation unmuted.')
        },
      },
      {
        id: 'search',
        label: showChatSearch ? 'Close search' : 'Search messages',
        icon: <Search size={16}/>,
        onSelect: () => setShowChatSearch((value) => !value),
      },
      {
        id: 'select',
        label: selectingMessages ? 'Cancel selection' : 'Select messages',
        icon: <CheckSquare size={16}/>,
        disabled: !isSecureOrTestContext() || sending,
        onSelect: () => {
          setSelectingMessages((value) => !value)
          setSelectedMessages([])
        },
      },
      ...(selectingMessages && selectedMessages.length > 0 ? [{
        id: 'delete-selected',
        label: `Delete selected messages (${selectedMessages.length})`,
        icon: <Trash2 size={16}/>,
        danger: true,
        dividerBefore: true,
        disabled: !isSecureOrTestContext() || sending,
        onSelect: () => {
          if (window.confirm(`Redact ${selectedMessages.length} selected message(s)? Uploaded encrypted files may remain on the server.`)) {
            void deleteMessages(selectedMessages)
          }
        },
      }] : []),
      {
        id: 'delete',
        label: 'Delete conversation',
        icon: <Trash2 size={16}/>,
        danger: true,
        dividerBefore: !(selectingMessages && selectedMessages.length > 0),
        disabled: !isSecureOrTestContext() || busy,
        onSelect: () => setConfirmDeleteChat(true),
      },
      {
        id: 'contact-verification',
        label: 'Contact & verification',
        icon: <ShieldCheck size={16}/>,
        dividerBefore: true,
        onSelect: () => {
          setVerificationInitialTab('contact')
          setShowVerificationDialog(true)
          verificationServiceRef.current?.reconcileInProgressRequests()
          void verificationServiceRef.current?.refreshDevices()
          void refreshSecuritySetupStatus()
        },
      },
    ]}
  />
</>}</div></header>
      <div className="security-banner"><LockKeyhole size={15}/><span><strong>{insecureTestMode ? 'Insecure HTTP test mode' : !window.isSecureContext ? 'Secure HTTPS connection required' : active?.hasEncryptionStateEvent() ? 'End-to-end encryption is on' : 'Encrypted direct chats only'}</strong><span className="banner-separator">·</span> {insecureTestMode ? 'Your password/session are exposed on this LAN, and the page could be modified. Use only a throwaway account on trusted Wi-Fi; never send sensitive chats.' : !window.isSecureContext ? 'This HTTP address cannot safely protect account credentials or chat sessions. Sending is disabled.' : active && !peerJoined ? 'Waiting for the other person to accept the invitation before you can send.' : !cryptoReady ? 'Preparing this device’s encryption keys…' : 'SAS device verification is available, but two-device security testing is incomplete. Do not use this build for sensitive messages.'}</span></div>
      {tabRole === 'standby' && <div className="standby-banner" role="status"><span>This Matrix device session is active in another open browser tab. To protect your encrypted store and refresh tokens, syncing is paused here.</span><button type="button" className="auth-submit" onClick={() => coordinatorRef.current?.requestTakeover()}>Use in this tab</button></div>}
      {activeSection === 'invitations' ? (
        <InvitationsView
          items={invitationItems}
          busyRoomId={invitationBusyRoomId}
          errorMessage={invitationError}
          onAccept={(roomId) => void handleAcceptInvitation(roomId)}
          onReject={(roomId) => void handleRejectInvitation(roomId)}
          onDelete={(item) => void handleDeleteInvitation(item)}
        />
      ) : active ? <div className="timeline" key={active.roomId} ref={timelineRef} onScroll={(event) => { const element = event.currentTarget; autoScrollTimeline.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120 }}><div className="messages">{active.oldState.paginationToken !== null && <button className="load-earlier" type="button" disabled={loadingEarlier} onClick={() => void loadEarlierMessages()}>{loadingEarlier ? "Loading earlier messages…" : "Load earlier messages"}</button>}{visibleMessages.map((message) => <ChatMessageRow
          key={message.id}
          message={message}
          author={messageAuthorLabel(active, message.sender, session.userId)}
          mine={message.sender === session.userId}
          selectionMode={selectingMessages}
          selected={selectedMessages.includes(message.id)}
          busy={sending}
          canManage={isSecureOrTestContext()}
          downloadedUrl={downloads[message.id]}
          downloading={Boolean(downloadingIds[message.id])}
          downloadError={downloadErrors[message.id]}
          onSelect={(checked) => setSelectedMessages((current) => checked ? [...new Set([...current, message.id])] : current.filter((id) => id !== message.id))}
          onReply={() => { setReplyingTo(message); setEditingMessage(null); window.setTimeout(() => draftInput.current?.focus(), 0) }}
          onEdit={() => beginEdit(message)}
          onDelete={() => { if (window.confirm('Redact this message? Uploaded encrypted files may remain on the server.')) void deleteMessages([message.id]) }}
          quickEmojis={quickReactionEmojis}
          recentEmojis={recentReactionEmojis}
          onReact={(emoji) => void reactToMessage(message, emoji)}
          onCopy={(text) => void copyMessage(text)}
          onInfo={() => notify(`${message.sender} · ${new Date(message.timestamp).toLocaleString()}${message.read ? ' · Read' : ''}`)}
          onOpenAttachment={() => void downloadFile(message)}
          onCancelAttachment={() => cancelDownloadFile(message.id)}
          onOpenImageViewer={message.kind === 'm.image' && downloads[message.id] ? () => setViewerImageId(message.id) : undefined}
          onRetryPending={() => void retryPendingMessage(message)}
          onCancelPending={() => void cancelPendingMessage(message)}
        />)}</div>{chatSearch.trim() && visibleMessages.length === 0 && messages.length > 0 && <div className="no-search-results">No messages match “{chatSearch}”.</div>}{messages.length === 0 && <div className="empty-chat"><div className="empty-chat-icon"><LockKeyhole size={20}/></div><h2>{active.hasEncryptionStateEvent() ? 'Encrypted conversation' : 'This room is not encrypted'}</h2><p>{active.hasEncryptionStateEvent() ? <>Messages are encrypted on this device before they reach the homeserver. Verify your contact’s device to confirm their identity.</> : 'SA Chat blocks sending to rooms without an encryption state.'}</p></div>}</div> : (syncStatus === 'offline' || Boolean(syncError)) ? <div className="empty-chat"><div className="empty-chat-icon"><Search size={20}/></div><h2>Can’t load conversations</h2><p>{syncError || 'Waiting for the homeserver to finish syncing your account.'}</p></div> : <div className="empty-chat"><div className="empty-chat-icon"><Search size={20}/></div><h2>No conversations yet</h2><p>Find a person by their full Matrix ID, for example <strong>@alex:chat.example.com</strong>.</p><button className="auth-submit" onClick={() => setShowNewChat(true)}><Plus size={15}/> Find a person</button></div>}
      {showChatSearch && active && <div className="chat-search-bar"><Search size={15}/><input autoFocus value={chatSearch} onChange={(event) => setChatSearch(event.target.value)} placeholder="Search this conversation" aria-label="Search this conversation"/><span>{visibleMessages.length}/{messages.length}</span><button type="button" aria-label="Close search" onClick={() => { setShowChatSearch(false); setChatSearch('') }}><X size={15}/></button></div>}
      {replyingTo && active && <div className="reply-compose"><span><strong>Replying to {replyingTo.sender === session.userId ? 'yourself' : roomTitle(active, session.userId)}</strong><small>{replyingTo.body}</small></span><button type="button" aria-label="Cancel reply" onClick={() => setReplyingTo(null)}><X size={15}/></button></div>}
      {typingParticipants.length > 0 && active && <div className="typing-indicator" aria-live="polite"><Avatar name={typingParticipants[0]!.displayName} small/><div className="typing-indicator-bubble"><span>{formatTypingSummary(typingParticipants)}</span><span className="typing-dots" aria-hidden="true"><i/><i/><i/></span></div></div>}
      {editingMessage && <div className="edit-banner">Editing your message<button type="button" onClick={() => { setEditingMessage(null); setDraft('') }}>Cancel</button></div>}
      {activeSection === 'chats' && pendingImages.length > 0 && !editingMessage && <div className="composer-image-previews" aria-label="Pending pasted images">
        {pendingImages.map((item) => <div className="composer-image-preview-card" key={item.id}>
          <img className="composer-image-preview-thumb" src={item.previewUrl} alt={item.file.name}/>
          <div className="composer-image-preview-meta">
            <span className="composer-image-preview-name">{item.file.name}</span>
            <small>{item.width && item.height ? `${item.width}×${item.height} · ` : ''}{Math.max(1, Math.round(item.file.size / 1024))} KB</small>
          </div>
          <button type="button" className="composer-image-preview-remove" aria-label={`Remove ${item.file.name}`} disabled={Boolean(uploadingTxnId)} onClick={() => removePendingImage(item.id)}><X size={14}/></button>
        </div>)}
      </div>}
      {activeSection === 'chats' && <form className="composer matrix-composer" onSubmit={sendMessage}>
        <input ref={fileInput} type="file" multiple accept="image/*,video/*,audio/*,.gif,.pdf,.txt,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.rar,.7z,.csv,.odt,.ods,.odp,.rtf,.xml,.yaml,.yml,.md" className="visually-hidden-file" onChange={(event) => void sendFiles(event.target.files)}/>
        <GlassPopover>
          <GlassPopoverTrigger type="button" className="tool-btn attach-popover-trigger" title={!window.crypto?.subtle ? 'Encrypted files require HTTPS' : 'Attach encrypted files from this device'} aria-label="Attach files from this device" disabled={!canSend || Boolean(uploadingTxnId) || sending || Boolean(editingMessage) || !window.crypto?.subtle}><File size={16}/></GlassPopoverTrigger>
          <GlassPopoverContent over="edge" side="top" align="start" className="attachment-glass-popover">
            <GlassPopoverTitle>Add attachment</GlassPopoverTitle>
            <GlassPopoverDescription>Files are encrypted before upload. Choose from this device.</GlassPopoverDescription>
            <GlassPopoverClose className="attachment-menu-action" onClick={() => openFilePicker('image/*,video/*,.gif')}><span className="attachment-menu-icon"><ImagePlus size={16}/></span>Photos & videos</GlassPopoverClose>
            <GlassPopoverClose className="attachment-menu-action" onClick={() => openFilePicker('audio/*')}><span className="attachment-menu-icon"><File size={16}/></span>Audio files</GlassPopoverClose>
            <GlassPopoverClose className="attachment-menu-action" onClick={() => openFilePicker('.pdf,.txt,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.rar,.7z,.csv,.odt,.ods,.odp,.rtf,.xml,.yaml,.yml,.md')}><span className="attachment-menu-icon"><FileText size={16}/></span>Documents & archives</GlassPopoverClose>
            <GlassPopoverClose className="attachment-menu-action" onClick={() => openFilePicker('image/*,video/*,audio/*,.gif,.pdf,.txt,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.rar,.7z,.csv,.odt,.ods,.odp,.rtf,.xml,.yaml,.yml,.md')}><span className="attachment-menu-icon"><File size={16}/></span>Browse all supported files</GlassPopoverClose>
          </GlassPopoverContent>
        </GlassPopover>
        <button ref={emojiToggleRef} data-glass-host="" type="button" className="tool-btn emoji-compose-toggle" aria-label="Choose emoji" title="Choose emoji" aria-expanded={showEmojiPicker} disabled={!canSend || sending} onMouseDown={(event) => event.preventDefault()} onClick={() => setShowEmojiPicker((value) => !value)}><GlassLayer material="clear" tint={0.55} blur={8} swell={!(!canSend || sending)} pull={!(!canSend || sending)} disabled={!canSend || sending} optics={EMOJI_BUTTON_GLASS_OPTICS} /><Smile size={17}/></button>
        <AnchoredEmojiPicker
          open={showEmojiPicker}
          anchorElement={emojiToggleRef.current}
          recentEmojis={recentReactionEmojis}
          preferredSide="top"
          align="start"
          onSelectEmoji={insertChatEmoji}
          onClose={() => setShowEmojiPicker(false)}
        />
        <textarea ref={draftInput} value={draft} onChange={(event) => updateDraft(event.target.value)} onPaste={(event) => void handleComposerPaste(event)} placeholder={editingMessage ? 'Edit your message…' : !cryptoAvailable ? 'Preparing encrypted device…' : active && !peerJoined ? 'Waiting for the other person to join…' : syncStatus === 'offline' && canSend ? 'Offline — type to queue an encrypted message…' : canSend ? (compactComposer ? 'Message...' : 'Write an encrypted message…') : 'Select an encrypted conversation'} disabled={!canSend || (Boolean(editingMessage) && sending)} rows={1} onKeyDown={(event) => { handleComposerKeyDown(event, sendOnEnter) }}/>
        <span className={`composer-hint ${uploadStatus ? 'uploading' : ''}`} aria-live="polite">{uploadStatus ? <span className="upload-status-row">{uploadStatus}{uploadingTxnId && <button type="button" className="upload-cancel-btn" onClick={() => void cancelActiveUpload()}>Cancel upload</button>}</span> : 'Enter to send · Shift + Enter for a new line'}</span>
        <GlassButton type="button" material="clear" size="sm" className="schedule-send-btn glass-schedule-button" disabled={!canSend || !draft.trim() || sending || Boolean(editingMessage) || !window.crypto?.subtle || !window.indexedDB} aria-label="Schedule message" title={!window.crypto?.subtle ? 'Secure browser storage is required to schedule messages' : 'Schedule message'} onClick={() => { setScheduleAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000))); setShowScheduleDialog(true) }}><CalendarClock size={17}/></GlassButton>
        <GlassButton type="submit" material="tinted" size="sm" className="send-btn send-icon-only glass-send-button" disabled={!canSend || (!draft.trim() && pendingImages.length === 0) || Boolean(uploadingTxnId) || (Boolean(editingMessage) && sending)} aria-label={editingMessage ? 'Save edited message' : syncStatus === 'offline' ? 'Queue encrypted message' : 'Send encrypted message'} title={editingMessage ? 'Save message' : syncStatus === 'offline' ? 'Queue to send when reconnected' : 'Send message'}>{editingMessage && sending ? <LockKeyhole size={17}/> : <Send size={18}/>}</GlassButton>
      </form>}
      {showScheduleDialog && active && <div className="modal-scrim schedule-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setShowScheduleDialog(false) }}><section className="schedule-modal" role="dialog" aria-modal="true" aria-labelledby="schedule-title"><div className="modal-heading"><div><span>SCHEDULED ON THIS DEVICE</span><h2 id="schedule-title">Schedule message</h2></div><button type="button" className="icon-btn" aria-label="Close schedule dialog" disabled={busy} onClick={() => setShowScheduleDialog(false)}><X size={17}/></button></div><p className="schedule-notice">The message is encrypted in local browser storage and sent when this app is open and connected. If the due time passes while you’re away, it sends after you return online.</p><form className="schedule-form" onSubmit={(event) => void scheduleCurrentMessage(event)}><label>Date and time<input type="datetime-local" required min={localDateTimeValue(new Date(Date.now() + 60_000))} value={scheduleAt} onChange={(event) => setScheduleAt(event.target.value)}/></label><div className="schedule-preview"><small>Message preview</small><p>{draft}</p></div><div className="schedule-actions"><button type="button" className="chat-header-action" disabled={busy} onClick={() => setShowScheduleDialog(false)}>Cancel</button><button type="submit" className="auth-submit" disabled={busy || !draft.trim()}><Send size={15}/> {busy ? 'Scheduling…' : 'Schedule message'}</button></div></form><div className="scheduled-list"><h3>Pending in this chat</h3>{scheduledMessages.filter((message) => message.userId === session.userId && message.roomId === active.roomId).map((message)=><div className="scheduled-item" key={message.id}><span><time>{new Date(message.sendAt).toLocaleString()}</time><small>{message.body}</small></span><button type="button" aria-label="Cancel scheduled message" disabled={busy} onClick={()=>void cancelScheduledMessage(message)}><X size={14}/></button></div>)}{!scheduledMessages.some((message)=>message.userId===session.userId&&message.roomId===active.roomId)&&<p className="scheduled-empty">No messages scheduled in this chat.</p>}</div></section></div>}
    </section>

    <nav className={`mobile-nav ${mobileView === 'chat' ? 'mobile-nav-hidden' : ''}`} aria-label="Main navigation">
      <button className={`mobile-nav-item ${activeSection === 'chats' ? 'mobile-nav-active' : ''}`} aria-current={activeSection === 'chats' ? 'page' : undefined} onClick={() => { setActiveSection('chats'); setMobileView('chats') }}><MessageCircle size={20}/><span>Chats</span></button>
      <button className={`mobile-nav-item ${activeSection === 'invitations' ? 'mobile-nav-active' : ''}`} aria-current={activeSection === 'invitations' ? 'page' : undefined} onClick={() => { setActiveSection('invitations'); setMobileView('chat') }}><span className="mobile-nav-icon-wrap"><Inbox size={20}/>{pendingInvitations.length > 0 && <span className="nav-badge mobile-nav-badge">{pendingInvitations.length}</span>}</span><span>Invitations</span></button>
      <button className="mobile-nav-item" onClick={() => { setVerificationInitialTab(activeVerificationCount > 0 ? 'requests' : 'contact'); setShowVerificationDialog(true); verificationServiceRef.current?.reconcileInProgressRequests(); void verificationServiceRef.current?.refreshDevices(); void refreshSecuritySetupStatus() }}><span className="mobile-nav-icon-wrap"><ShieldCheck size={20}/>{pendingIncomingVerificationCount > 0 && <span className="nav-badge mobile-nav-badge">{pendingIncomingVerificationCount}</span>}</span><span>Verify</span></button>
      <button className="mobile-nav-item mobile-nav-new" onClick={() => { setShowNewChat(true); setDialogError('') }}><span className="mobile-nav-plus"><Plus size={20}/></span><span>New chat</span></button>
      <button className="mobile-nav-item" onClick={() => setShowAccount(true)}><UserRound size={20}/><span>Account</span></button>
    </nav>

    {showNewChat && <div className="modal-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowNewChat(false) }}><section className="new-chat-modal" role="dialog" aria-modal="true" aria-labelledby="new-chat-title"><div className="modal-heading"><div><span>NEW ENCRYPTED CONVERSATION</span><h2 id="new-chat-title">Find a person</h2></div><button className="icon-btn" aria-label="Close" onClick={() => setShowNewChat(false)}><X size={17}/></button></div><p>Search with the exact Matrix ID. SA Chat will invite them to a private encrypted room.</p><form className="contact-search-form" onSubmit={findUser}><input required value={query} onChange={(event) => { setQuery(event.target.value); setFoundUsers([]); setDialogError('') }} placeholder="@person:chat.example.com"/><button className="auth-submit" disabled={busy}><Search size={14}/> Search</button></form>{dialogError && <div className="auth-error" role="alert">{dialogError}</div>}{foundUsers.map((contact) => <div className="found-contact" key={contact.user_id}><Avatar name={contact.display_name || contact.user_id}/><div><strong>{contact.display_name || contact.user_id}</strong><small>{contact.user_id}</small></div><button className="auth-submit" disabled={busy} onClick={() => void startChat(contact)}>{busy ? 'Opening…' : 'Start chat'}</button></div>)}<div className="modal-security"><LockKeyhole size={14}/><span>The room is created with Matrix Megolm encryption. The other person must accept the invitation.</span></div></section></div>}
    {emptyRoomToRemove && <div className="modal-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !emptyRoomRemoveBusy) setEmptyRoomToRemove(null) }}><section className="confirm-modal" role="dialog" aria-modal="true" aria-labelledby="remove-empty-room-title"><div className="modal-heading"><div><span>EMPTY ROOM</span><h2 id="remove-empty-room-title">Remove from chats?</h2></div><button type="button" className="icon-btn" aria-label="Cancel" disabled={emptyRoomRemoveBusy} onClick={() => setEmptyRoomToRemove(null)}><X size={17}/></button></div><p><strong>{roomTitle(emptyRoomToRemove, session.userId)}</strong> has no messages. Removing it will leave and forget this room for your account (<code>{session.userId}</code>) only; it will not globally delete the room for anyone else.</p>{emptyRoomRemoveError && <div className="auth-error" role="alert">{emptyRoomRemoveError}</div>}<div className="confirm-actions"><button type="button" className="chat-header-action" disabled={emptyRoomRemoveBusy} onClick={() => setEmptyRoomToRemove(null)}>Cancel</button><button type="button" className="auth-submit danger-submit" disabled={emptyRoomRemoveBusy} onClick={() => void removeEmptyRoom()}>{emptyRoomRemoveBusy ? 'Removing…' : 'Remove from chats'}</button></div></section></div>}
    {confirmDeleteChat && <div className="modal-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setConfirmDeleteChat(false) }}><section className="confirm-modal" role="dialog" aria-modal="true" aria-labelledby="delete-chat-title"><div className="modal-heading"><div><span>REMOVE CONVERSATION</span><h2 id="delete-chat-title">Delete this chat?</h2></div><button className="icon-btn" aria-label="Cancel" onClick={() => setConfirmDeleteChat(false)}><X size={17}/></button></div><p>This leaves the Matrix room and removes it from your account. It does not delete the other person’s copy or erase the room from the homeserver.</p><div className="confirm-actions"><button type="button" className="chat-header-action" disabled={busy} onClick={() => setConfirmDeleteChat(false)}>Cancel</button><button type="button" className="auth-submit danger-submit" disabled={busy} onClick={() => void removeChat()}>{busy ? 'Removing…' : 'Leave and remove chat'}</button></div></section></div>}    {showAccount && <div className="modal-scrim account-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowAccount(false) }}><section className="account-modal" role="dialog" aria-modal="true" aria-labelledby="account-title"><div className="modal-heading"><div><span>YOUR SA CHAT PROFILE</span><h2 id="account-title">Account</h2></div><div className="account-heading-actions"><OverflowMenu triggerLabel="Account options" menuLabel="Account actions" triggerClassName="account-header-mobile-menu" items={[{ id: 'sessions', label: 'Sessions & devices', icon: <Smartphone size={16}/>, onSelect: () => { setShowAccount(false); setVerificationInitialTab('devices'); setShowVerificationDialog(true); void verificationServiceRef.current?.refreshDevices(); void refreshSecuritySetupStatus() } }, { id: 'recovery', label: 'Encryption & chat recovery', icon: <LockKeyhole size={16}/>, onSelect: () => { setShowAccount(false); setKeyRecoveryStatus(''); setRecoveryModalTab('recovery_key'); setShowKeyRecovery(true) } }, { id: 'notifications', label: 'Notifications', icon: <Bell size={16}/>, onSelect: () => { setShowAccount(false); setShowNotificationSettings(true) } }, { id: 'theme-loading', label: 'Change Loading Screen UI', icon: <Palette size={16}/>, dividerBefore: true, onSelect: () => { setShowAccount(false); setShowLoadingScreenStudio(true) } }, { id: 'theme-app', label: 'Change Theme UI', icon: <Palette size={16}/>, onSelect: () => { setShowAccount(false); setShowAppThemeStudio(true) } }]} /><button className="icon-btn" aria-label="Close account" onClick={() => setShowAccount(false)}><X size={17}/></button></div></div><div className="account-profile"><Avatar name={session.userId}/><strong>{session.userId}</strong><small>Matrix account</small></div><div className="account-session-meta"><div><span>Device ID</span><strong><code>{session.deviceId}</code></strong></div><div><span>Platform</span><strong>{inferDevicePlatformLabel()}</strong></div><div><span>Session mode</span><strong>{session.rememberMe ? 'Remembered on this device' : 'Session-only'}</strong></div>{session.sessionExpiresAt && <div><span>Remembered until</span><strong>{new Date(session.sessionExpiresAt).toLocaleString()}</strong></div>}<div><span>Key backup</span><strong>{backupSnapshot ? labelForKeyBackupState(backupSnapshot.state) : 'Checking…'}</strong></div></div><div className="account-security"><LockKeyhole size={16}/><span><strong>Encrypted chats</strong><small>Device verification requires an explicit SAS comparison. Encrypted chat backup protects history across devices.</small></span></div><div className="account-session-actions"><button type="button" className="auth-submit" onClick={() => triggerDeviceLock()}><LockKeyhole size={15}/> Lock this device</button><button type="button" className="chat-header-action" onClick={() => { setShowAccount(false); setShowLeaveDeviceModal(true) }}><LogOut size={15}/> Sign out &amp; revoke device</button></div></section></div>}
    {showNotificationSettings && <div className="modal-scrim account-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowNotificationSettings(false) }}><section className="account-modal" role="dialog" aria-modal="true" aria-labelledby="notification-settings-title"><div className="modal-heading"><div><span>NATIVE ALERTS &amp; WEB PUSH</span><h2 id="notification-settings-title">Notifications</h2></div><button type="button" className="icon-btn" aria-label="Close notification settings" onClick={() => setShowNotificationSettings(false)}><X size={17}/></button></div><NotificationSettingsSection prefs={notificationPrefs} permission={browserNotificationPermission} pushStatus={pushStatus} pushDetail={pushDetail} gatewayConfig={pushGatewayConfig} localOnlyOrigin={isLocalOnlyOrigin()} busy={pushBusy} onEnableNotifications={() => void handleEnableNotifications()} onToggleOsNotifications={(enabled) => void handleToggleOsNotifications(enabled)} onToggleBackgroundPush={(enabled) => void handleToggleBackgroundPush(enabled)} onToggleSound={(enabled) => updateNotificationPrefs((prev) => ({ ...prev, soundEnabled: enabled }))} onToggleShowPreview={(enabled) => updateNotificationPrefs((prev) => ({ ...prev, showMessagePreview: enabled }))} onTestNotification={() => void handleTestOsNotification()} onUnmuteAll={() => updateNotificationPrefs((prev) => ({ ...prev, mutedRoomIds: [] }))} /></section></div>}
    {showKeyRecovery && <EncryptionRecoveryModal
      open={showKeyRecovery}
      connected={syncStatus === 'connected'}
      busy={busy}
      backupSnapshot={backupSnapshot}
      recoveryProgress={recoveryProgress}
      initialTab={recoveryModalTab}
      recoveryKeyFilePassphrase={keyPassphrase}
      recoveryKeyFileStatus={keyRecoveryStatus}
      onRecoveryKeyFilePassphraseChange={setKeyPassphrase}
      onClose={() => setShowKeyRecovery(false)}
      onRefreshBackup={() => keyBackupServiceRef.current ? keyBackupServiceRef.current.refreshStatus({ forceServerCheck: true, silentCacheUnlock: true }) : Promise.resolve(null)}
      onSetupAndUploadBackup={async (unlockCredential) => {
        const svc = keyBackupServiceRef.current
        if (!svc) throw new Error('Key backup service is not connected.')
        const result = await svc.setupAndUploadHistoricalBackup(unlockCredential ? { unlockCredential } : {})
        await refreshSecuritySetupStatus()
        notify(result.uploadedVerified ? 'Encrypted key backup is verified and uploaded.' : 'Encrypted key backup enabled.')
        return result
      }}
      onRestoreWithRecoveryKey={async (encodedKey) => {
        const svc = keyBackupServiceRef.current
        if (!svc) throw new Error('Key backup service is not connected.')
        const result = await svc.restoreWithRecoveryKey(encodedKey)
        await refreshSecuritySetupStatus()
        await verificationServiceRef.current?.refreshDevices()
        if (client) {
          refreshRooms(client)
          const currentRoom = client.getRoom(activeRoomRef.current)
          if (currentRoom) {
            const { roomMessages } = await import('./matrixChat')
            setMessages(roomMessages(currentRoom, outboxRef.current))
          }
        }
        return result
      }}
      onRestoreWithPassphrase={async (passphrase) => {
        const svc = keyBackupServiceRef.current
        if (!svc) throw new Error('Key backup service is not connected.')
        const result = await svc.restoreWithPassphrase(passphrase)
        await refreshSecuritySetupStatus()
        await verificationServiceRef.current?.refreshDevices()
        if (client) {
          refreshRooms(client)
          const currentRoom = client.getRoom(activeRoomRef.current)
          if (currentRoom) {
            const { roomMessages } = await import('./matrixChat')
            setMessages(roomMessages(currentRoom, outboxRef.current))
          }
        }
        return result
      }}
      onAddRecoveryPassphrase={async (existingKey, newPass) => {
        const svc = keyBackupServiceRef.current
        if (!svc) throw new Error('Key backup service is not connected.')
        await svc.addRecoveryPassphraseToAccount(existingKey, newPass)
        await refreshSecuritySetupStatus()
        notify('Added encryption recovery passphrase while keeping existing keys active.')
      }}
      securitySetupStatus={securitySetupStatus}
      otherTrustedDeviceCount={
        verificationSnapshot.users
          .find((entry) => entry.userId === session?.userId)
          ?.devices.filter((device) => !device.isCurrent && device.trust === 'verified').length ?? 0
      }
      onReplaceRecoveryKey={async (prompts) => {
        const setup = securitySetupRef.current
        const originUserId = sessionRef.current?.userId ?? null
        if (!setup || !originUserId) throw new Error('Matrix security setup is not connected.')
        const status = await setup.replaceRecoveryKey(prompts)
        if (securitySetupRef.current !== setup || sessionRef.current?.userId !== originUserId || loggingOutRef.current) {
          throw new Error('The active Matrix session changed before recovery status could be refreshed.')
        }
        setSecuritySetupStatus(status)
        await keyBackupServiceRef.current?.refreshStatus({ forceServerCheck: true, silentCacheUnlock: true }).catch(() => undefined)
        await verificationServiceRef.current?.refreshDevices()
        if (securitySetupRef.current === setup && sessionRef.current?.userId === originUserId && !loggingOutRef.current) {
          notify('Recovery key replaced and verified.')
        }
        return status
      }}
      onResetLostRecoveryKey={async (prompts) => {
        const setup = securitySetupRef.current
        const originUserId = sessionRef.current?.userId ?? null
        if (!setup || !originUserId) throw new Error('Matrix security setup is not connected.')
        const result = await setup.resetLostRecoveryKey(prompts)
        if (securitySetupRef.current !== setup || sessionRef.current?.userId !== originUserId || loggingOutRef.current) {
          throw new Error('The active Matrix session changed before recovery status could be refreshed.')
        }
        setSecuritySetupStatus(result.status)
        await keyBackupServiceRef.current?.refreshStatus({ forceServerCheck: true, silentCacheUnlock: true }).catch(() => undefined)
        await verificationServiceRef.current?.refreshDevices()
        return result
      }}
      onReplaceKeyBackupDestructively={async (prompts) => {
        const setup = securitySetupRef.current
        const originUserId = sessionRef.current?.userId ?? null
        if (!setup || !originUserId) throw new Error('Matrix security setup is not connected.')
        const result = await setup.replaceKeyBackupDestructively(prompts)
        if (securitySetupRef.current !== setup || sessionRef.current?.userId !== originUserId || loggingOutRef.current) {
          throw new Error('The active Matrix session changed before backup status could be refreshed.')
        }
        setSecuritySetupStatus(result.status)
        await keyBackupServiceRef.current?.refreshStatus({ forceServerCheck: true, silentCacheUnlock: true }).catch(() => undefined)
        await verificationServiceRef.current?.refreshDevices()
        return result
      }}
      onOpenVerification={() => {
        setShowKeyRecovery(false)
        setShowVerificationDialog(true)
        void verificationServiceRef.current?.refreshDevices()
        void refreshSecuritySetupStatus()
      }}
      onOpenSecuritySetup={() => {
        setShowKeyRecovery(false)
        setShowSecuritySetup(true)
        void refreshSecuritySetupStatus()
      }}
      onExportKeyFile={exportRoomKeys}
      onImportKeyFile={importRoomKeyFile}
      onSignOut={() => { setShowKeyRecovery(false); void logout() }}
      settingsSlot={<>
        <div className="chat-settings-section"><h3>Theme</h3><div className="theme-settings-card"><div className="theme-settings-info"><span className="theme-settings-icon" aria-hidden="true"><Palette size={17}/></span><div className="theme-settings-copy"><strong>Change Loading Screen UI</strong><small>Personalize your startup experience.</small></div></div><button type="button" className="chat-header-action" onClick={() => { setShowKeyRecovery(false); setShowLoadingScreenStudio(true) }}>Open Studio</button></div><div className="theme-settings-card"><div className="theme-settings-info"><span className="theme-settings-icon" aria-hidden="true"><Palette size={17}/></span><div className="theme-settings-copy"><strong>Application Theme</strong><small>Personalize the appearance of your entire SA Chat experience.</small></div></div><button type="button" className="chat-header-action" onClick={() => { setShowKeyRecovery(false); setShowAppThemeStudio(true) }}>Change Theme UI</button></div></div>
        <div className="chat-settings-section"><h3>Chat settings</h3><label className="setting-toggle"><span>Typing indicators</span><input type="checkbox" checked={typingEnabled} onChange={(event) => setTypingEnabled(event.target.checked)}/></label><label className="setting-toggle"><span>Press Enter to send</span><input type="checkbox" checked={sendOnEnter} onChange={(event) => setSendOnEnter(event.target.checked)}/></label><label className="setting-toggle"><span>Send read receipts</span><input type="checkbox" checked={readReceiptsEnabled} onChange={(event) => setReadReceiptsEnabled(event.target.checked)}/></label></div>
        <DeviceLockSettingsSection
          record={deviceLockRecord}
          busy={deviceLockBusy}
          onEnableLock={() => { setLockSetupMode('enable'); setLockAfterSetupSave(false); setShowKeyRecovery(false); setShowLockSetupModal(true) }}
          onChangePin={() => { setLockSetupMode('change'); setLockAfterSetupSave(false); setShowKeyRecovery(false); setShowLockSetupModal(true) }}
          onLockNow={() => { setShowKeyRecovery(false); triggerDeviceLock() }}
          onDisableLock={() => {
            if (!session) return
            clearDeviceLockRecord(session.homeserver, session.userId)
            setDeviceLockRecord(null)
            lockChannelRef.current?.post({
              type: 'config-updated',
              accountKey: lockAccountKey,
              fromTabId: lockTabIdRef.current,
              updatedAt: Date.now(),
            })
            notify('Local device lock disabled.')
          }}
          onChangeTimeout={(timeout) => {
            if (!session) return
            const updated = updateDeviceLockTimeout({ homeserver: session.homeserver, userId: session.userId, autoLockTimeout: timeout })
            if (updated) {
              setDeviceLockRecord(updated)
              lockChannelRef.current?.post({
                type: 'config-updated',
                accountKey: updated.accountKey,
                fromTabId: lockTabIdRef.current,
                updatedAt: updated.updatedAt,
              })
            }
          }}
        />
        <NotificationSettingsSection
          prefs={notificationPrefs}
          permission={browserNotificationPermission}
          pushStatus={pushStatus}
          pushDetail={pushDetail}
          gatewayConfig={pushGatewayConfig}
          localOnlyOrigin={isLocalOnlyOrigin()}
          busy={pushBusy}
          onEnableNotifications={() => void handleEnableNotifications()}
          onToggleOsNotifications={(enabled) => void handleToggleOsNotifications(enabled)}
          onToggleBackgroundPush={(enabled) => void handleToggleBackgroundPush(enabled)}
          onToggleSound={(enabled) => updateNotificationPrefs((prev) => ({ ...prev, soundEnabled: enabled }))}
          onToggleShowPreview={(enabled) => updateNotificationPrefs((prev) => ({ ...prev, showMessagePreview: enabled }))}
          onTestNotification={() => void handleTestOsNotification()}
          onUnmuteAll={() => updateNotificationPrefs((prev) => ({ ...prev, mutedRoomIds: [] }))}
        />
        <InstallAppSection />
        <div className="chat-settings-section"><h3>Quick reactions</h3><p className="reaction-settings-help">Choose up to 8 emoji to show in the reaction menu. Your choices and recent reactions stay in this browser.</p><div className="reaction-settings-list">{quickReactionEmojis.map((emoji,index)=><span className="reaction-setting-item" key={`${emoji}-${index}`}><button type="button" title="Replace emoji" onClick={()=>{setReactionSearch('');setReactionEditSlot(index)}}>{emoji}</button><button type="button" aria-label={`Remove ${emoji}`} onClick={()=>setQuickReactionEmojis((items)=>items.filter((_,itemIndex)=>itemIndex!==index))}><X size={12}/></button></span>)}</div><div className="reaction-settings-actions"><button type="button" className="chat-header-action" disabled={quickReactionEmojis.length>=8} onClick={()=>{setReactionSearch('');setReactionEditSlot(-1)}}><Plus size={13}/> Add emoji</button><button type="button" className="chat-header-action" onClick={()=>setQuickReactionEmojis(defaultQuickReactionEmojis)}>Reset defaults</button></div>{reactionEditSlot!==null&&<ReactionEmojiChooser recent={recentReactionEmojis} query={reactionSearch} onQueryChange={setReactionSearch} onChoose={chooseQuickReactionEmoji} onClose={()=>setReactionEditSlot(null)} label="Choose a quick reaction"/>}</div>
      </>}
    />}
    <LoadingScreenStudio
      open={showLoadingScreenStudio}
      onClose={() => setShowLoadingScreenStudio(false)}
    />
    <AppThemeStudio
      open={showAppThemeStudio}
      onClose={() => setShowAppThemeStudio(false)}
    />
    <DeviceLockSetupModal
      open={showLockSetupModal}
      mode={lockSetupMode}
      lockAfterSave={lockAfterSetupSave}
      busy={deviceLockBusy}
      initialTimeout={deviceLockRecord?.autoLockTimeout ?? 15}
      onClose={() => { setShowLockSetupModal(false); setLockAfterSetupSave(false) }}
      onSave={handleSaveLockSetup}
    />
    <LeaveDeviceModal
      open={showLeaveDeviceModal}
      busy={busy}
      onClose={() => setShowLeaveDeviceModal(false)}
      onLockDevice={() => { setShowLeaveDeviceModal(false); triggerDeviceLock() }}
      onHardSignOut={() => void handleHardLogoutClearingLock()}
    />
    {pwaUpdateNotice}
    {showVerificationDialog && <DeviceVerificationDialog
      open={showVerificationDialog}
      snapshot={verificationSnapshot}
      roomSecuritySummary={active ? verificationServiceRef.current?.getRoomSecuritySummary(active.roomId) ?? null : null}
      securitySetupStatus={securitySetupStatus}
      sessionSummary={{
        rememberMe: Boolean(session.rememberMe),
        deviceId: session.deviceId,
        platform: inferDevicePlatformLabel(),
        createdAt: session.createdAt,
        lastActiveAt: session.lastActiveAt,
        sessionExpiresAt: session.sessionExpiresAt,
        backupStateLabel: backupSnapshot ? labelForKeyBackupState(backupSnapshot.state) : undefined,
      }}
      onOpenRecovery={() => {
        setShowVerificationDialog(false)
        setKeyRecoveryStatus('')
        setRecoveryModalTab('recovery_key')
        setShowKeyRecovery(true)
      }}
      ownUserId={session.userId}
      peerUserId={peerJoined ? peerUserId : undefined}
      peerRoomId={active && peerUserId && active.getMyMembership() === 'join' && active.hasEncryptionStateEvent() && peerJoined ? active.roomId : undefined}
      availableContacts={availableVerificationContacts}
      initialTab={verificationInitialTab}
      onSelectContact={(userId) => {
        setSelectedVerificationContactId((current) => current === userId ? current : userId)
        verificationServiceRef.current?.setObservedUsers([session.userId, peerUserId, userId])
      }}
      connected={syncStatus === 'connected'}
      busy={verificationBusy}
      actionError={verificationActionError}
      onDismissActionError={() => setVerificationActionError(null)}
      onClose={() => { setShowVerificationDialog(false); setVerificationInitialTab(undefined); setSelectedVerificationContactId(null); setVerificationActionError(null) }}
      onRefresh={() => { const service = verificationServiceRef.current; if (service) void service.refreshDevices(); void refreshSecuritySetupStatus() }}
      onOpenSecuritySetup={() => { setShowVerificationDialog(false); setShowSecuritySetup(true); void refreshSecuritySetupStatus() }}
      onRequestOwn={() => void runVerificationAction((service) => service.requestOwnUserVerification())}
      onRequestDevice={(userId, deviceId) => void runVerificationAction((service) => service.requestDeviceVerification(userId, deviceId))}
      onRequestPeer={(userId, roomId) => void runVerificationAction((service) => service.requestVerificationDM(userId, roomId))}
      onRenameDevice={async (deviceId, displayName, requestPassword, targetUserId) => {
        const service = verificationServiceRef.current
        if (!service || !window.isSecureContext || syncStatus !== 'connected') {
          throw new Error('Wait for a secure, connected Matrix session before renaming devices.')
        }
        setVerificationBusy(true)
        try {
          await service.renameDevice(deviceId, displayName, { requestPassword, targetUserId })
          setVerificationSnapshot(service.getSnapshot())
          notify('Device name updated.')
        } finally {
          setVerificationBusy(false)
        }
      }}
      onRevokeDevice={async (deviceId, requestPassword, options) => {
        const service = verificationServiceRef.current
        if (!service || !window.isSecureContext || syncStatus !== 'connected') {
          throw new Error('Wait for a secure, connected Matrix session before revoking devices.')
        }
        setVerificationBusy(true)
        try {
          const activeClient = client ?? socketClient.current
          const activeSession = sessionRef.current
          const isTargetingCurrent = Boolean(
            activeSession?.deviceId
            && deviceId.trim() === activeSession.deviceId.trim()
            && (!options?.targetUserId || options.targetUserId === activeSession.userId),
          )
          if (isTargetingCurrent && activeClient && activeSession) {
            const reg = await getActiveSwRegistration()
            await unregisterDeviceWebPush({
              client: activeClient,
              session: activeSession,
              appId: pushGatewayConfig.appId,
              registration: reg,
            }).catch(() => undefined)
          }
          const outcome = await service.revokeDevice(deviceId, requestPassword, options)
          if (outcome.revokedCurrentDevice) {
            const current = activeClient
    if (current) loggedOutClientsRef.current.add(current)
            const currentSession = sessionRef.current
            const matrixApi = await import('./matrixChat')
            // Web Push already unregistered before revokeDevice() while token was valid
            void postToServiceWorker({ type: 'SA_CHAT_CLEAR_PREFS' })
            await matrixApi.clearLocalSessionState(current, currentSession, {
              clearScheduledMessages: true,
              clearDeviceId: true,
            })
            coordinatorRef.current?.broadcastSessionTerminated('This device was revoked.')
            coordinatorRef.current?.dispose()
            coordinatorRef.current = null
            clearInsecureLanTestMode()
            setInsecureTestMode(false)
            resetWorkspace()
            setDialogError('You revoked this device session. Please sign in again.')
            setSession(null)
            setAuthReady(true)
          } else {
            await unregisterPushersForRevokedDevice(client ?? socketClient.current, deviceId, pushGatewayConfig.appId).catch(() => undefined)
            setVerificationSnapshot(service.getSnapshot())
            notify('Device revoked. Its active Matrix session has been terminated.')
          }
        } finally {
          setVerificationBusy(false)
        }
      }}
      onRevokeOtherDevices={async (requestPassword) => {
        const service = verificationServiceRef.current
        if (!service || !window.isSecureContext || syncStatus !== 'connected') {
          throw new Error('Wait for a secure, connected Matrix session before signing out other devices.')
        }
        setVerificationBusy(true)
        try {
          const revokedIds = await service.revokeOtherDevices(requestPassword)
          await Promise.all(revokedIds.map((revokedId) => unregisterPushersForRevokedDevice(client ?? socketClient.current, revokedId, pushGatewayConfig.appId)))
          setVerificationSnapshot(service.getSnapshot())
          if (revokedIds.length > 0) {
            notify(`Signed out ${revokedIds.length} other Matrix device(s).`)
          }
          return revokedIds
        } finally {
          setVerificationBusy(false)
        }
      }}
      onSetDeviceBlocked={async (userId, deviceId, blocked) => {
        const service = verificationServiceRef.current
        if (!service || !window.isSecureContext || syncStatus !== 'connected') {
          throw new Error('Wait for a secure, connected Matrix session before blocking or unblocking devices.')
        }
        setVerificationBusy(true)
        try {
          await service.setDeviceBlocked(userId, deviceId, blocked)
          setVerificationSnapshot(service.getSnapshot())
          notify(blocked ? 'Device blocked on this device.' : 'Device unblocked on this device.')
        } finally {
          setVerificationBusy(false)
        }
      }}
      onAccept={(id) => void runVerificationAction((service) => service.acceptRequest(id))}
      onReject={(id) => void runVerificationAction((service) => service.rejectRequest(id))}
      onStartSas={(id) => void runVerificationAction((service) => service.startSas(id))}
      onConfirmSas={async (id, requestRecoveryKey) => {
        await runVerificationAction(async (service) => {
          await service.confirmSas(id, requestRecoveryKey)
          await refreshSecuritySetupStatus()
        })
      }}
      onMismatchSas={(id) => void runVerificationAction((service) => service.mismatchSas(id))}
      onCancel={(id) => void runVerificationAction((service) => service.cancel(id))}
      onDismiss={(id) => void runVerificationAction((service) => service.dismiss(id))}
    />}
    {showSecuritySetup && <MatrixSecuritySetupDialog
      open={showSecuritySetup}
      connected={syncStatus === 'connected'}
      busy={securitySetupBusy}
      status={securitySetupStatus}
      onClose={() => { setShowSecuritySetup(false); setShowVerificationDialog(true) }}
      onRefresh={refreshSecuritySetupStatus}
      onSetup={runSecuritySetup}
      onOpenRecovery={() => {
        setShowSecuritySetup(false)
        setShowVerificationDialog(false)
        setKeyRecoveryStatus('')
        setRecoveryModalTab('recovery_key')
        setShowKeyRecovery(true)
      }}
    />}
    {toast && <div className="toast" role="status">{toast}</div>}
    {viewerImageId && active && session && (() => {
      const viewerImages: ViewerImageItem[] = messages
        .filter((msg) => msg.kind === 'm.image' && Boolean(downloads[msg.id]))
        .map((msg) => ({
          id: msg.id,
          url: downloads[msg.id]!,
          filename: msg.body || 'image',
          senderName: messageAuthorLabel(active, msg.sender, session.userId),
          timestamp: msg.timestamp,
        }))
      const idx = viewerImages.findIndex((item) => item.id === viewerImageId)
      if (idx < 0) return null
      return <ImageViewerModal images={viewerImages} activeIndex={idx} onChangeIndex={(nextIdx) => { const target = viewerImages[nextIdx]; if (target) setViewerImageId(target.id) }} onClose={() => setViewerImageId(null)} />
    })()}
  </main>
}

type MessageRowProps = {
  message: ChatMessage; author: string; mine: boolean; selectionMode: boolean; selected: boolean
  busy: boolean; canManage: boolean; downloadedUrl?: string; downloading?: boolean; downloadError?: string
  onSelect: (selected: boolean) => void
  quickEmojis: string[]; recentEmojis: string[]
  onReply: () => void; onEdit: () => void; onDelete: () => void; onReact: (emoji: string) => void; onCopy: (text: string) => void; onInfo: () => void
  onOpenAttachment: () => void; onCancelAttachment: () => void; onOpenImageViewer?: () => void; onRetryPending: () => void; onCancelPending: () => void
}

function ChatMessageRow({ message, author, mine, selectionMode, selected, busy, canManage, downloadedUrl, downloading, downloadError, quickEmojis, recentEmojis, onSelect, onReply, onEdit, onDelete, onReact, onCopy, onInfo, onOpenAttachment, onCancelAttachment, onOpenImageViewer, onRetryPending, onCancelPending }: MessageRowProps) {
  const [showReactions, setShowReactions] = useState(false)
  const [showFullReactionPicker, setShowFullReactionPicker] = useState(false)
  const [reactionPosition, setReactionPosition] = useState<{ left: number; top: number } | null>(null)
  const [contextPosition, setContextPosition] = useState<{ left: number; top: number } | null>(null)
  const reactionTriggerRef = useRef<HTMLButtonElement | null>(null)
  const reactionMoreRef = useRef<HTMLButtonElement | null>(null)
  const isPendingState = Boolean(message.status && message.status !== 'sent')
  useEffect(() => {
    if (!showReactions && !contextPosition) return
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setShowReactions(false); setShowFullReactionPicker(false); setContextPosition(null) } }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [showReactions, contextPosition])
  function openReactionPicker(anchor: { x: number; y: number }) {
    setContextPosition(null)
    setShowFullReactionPicker(false)
    setReactionPosition({ left: Math.max(8, Math.min(anchor.x, window.innerWidth - 340)), top: Math.max(8, Math.min(anchor.y, window.innerHeight - 360)) })
    setShowReactions(true)
  }
  function openContextMenu(event: ReactMouseEvent<HTMLElement>) {
    event.preventDefault()
    if (selectionMode || isPendingState) return
    setShowReactions(false)
    setContextPosition({ left: Math.max(8, Math.min(event.clientX, window.innerWidth - 220)), top: Math.max(8, Math.min(event.clientY, window.innerHeight - 340)) })
  }
  function chooseReaction(emoji: string) { onReact(emoji); setShowReactions(false); setShowFullReactionPicker(false); setContextPosition(null) }
  const statusLabel = message.status === 'sending'
    ? 'Sending…'
    : message.status === 'queued'
      ? 'Queued'
      : message.status === 'failed'
        ? 'Failed'
        : message.status === 'cancelled'
          ? 'Cancelled'
          : ''
  const isEmojiOnly = message.kind === 'm.text'
    && !message.replyTo
    && !message.attachment
    && !message.pendingAttachment
    && isEmojiOnlyText(message.body)
  return <article className={`message-row ${mine ? 'mine' : ''} ${message.status ? `is-${message.status}` : ''} ${isEmojiOnly ? 'emoji-only-message' : ''}`} onContextMenu={openContextMenu}>
    {!mine && <Avatar name={author} small/>}
    <div className="message-stack">
      {!mine && <span className="message-author">{author}</span>}
      {isEmojiOnly ? (
        <div className="emoji-only-content" data-emoji-only="true">
          <span className="emoji-only-glyphs">{message.body.trim()}</span>
        </div>
      ) : (
        <div className="bubble">
          {message.replyTo && <blockquote className="reply-quote"><strong>{message.replyTo.sender.split(':')[0].replace(/^@/, '')}</strong><span>{message.replyTo.body}</span></blockquote>}
          <span>{message.body}</span>
          {message.pendingAttachment && !message.attachment && <div className="pending-attachment-note"><File size={13}/> Encrypted file ({Math.max(1, Math.round(message.pendingAttachment.size / 1024))} KB)</div>}
          {message.attachment && <div className="attachment-actions-row">
            {message.kind === 'm.image' ? (
              <>
                {downloadedUrl && <button type="button" className="chat-image-thumb-btn" onClick={onOpenImageViewer} aria-label={`Open image ${message.body}`}><img className="chat-image-thumb" src={downloadedUrl} alt={message.body}/></button>}
                {!downloadedUrl && downloading && <div className="chat-image-loading" role="status"><span>Decrypting image…</span><button type="button" className="attachment-cancel-btn" onClick={onCancelAttachment}>Cancel</button></div>}
                {!downloadedUrl && !downloading && !downloadError && <button className="attachment-open" disabled={busy || !window.crypto?.subtle} onClick={onOpenAttachment}><File size={14}/>Decrypt & view image</button>}
                {downloadError && <div className="attachment-error" role="alert"><span>{downloadError}</span><button type="button" onClick={onOpenAttachment}>Retry</button></div>}
              </>
            ) : (
              <>
                <button className="attachment-open" disabled={busy || Boolean(downloading) || !window.crypto?.subtle} onClick={onOpenAttachment}><File size={14}/>{downloading ? 'Decrypting…' : downloadedUrl ? 'Decrypt again' : 'Decrypt & download'}</button>
                {downloading && <button type="button" className="attachment-cancel-btn" onClick={onCancelAttachment}>Cancel</button>}
                {downloadError && <div className="attachment-error" role="alert"><span>{downloadError}</span><button type="button" onClick={onOpenAttachment}>Retry</button></div>}
                {downloadedUrl && message.kind === 'm.video' && <video className="attachment-preview" src={downloadedUrl} controls/>}
                {downloadedUrl && message.kind === 'm.audio' && <audio className="attachment-audio" src={downloadedUrl} controls/>}
              </>
            )}
          </div>}
        </div>
      )}
      {!!message.reactions?.length && <div className="reaction-list">{message.reactions.map((reaction) => <button key={reaction.key} type="button" className={`reaction-chip ${reaction.mine ? 'reaction-mine' : ''}`} disabled={busy || !canManage} onClick={() => onReact(reaction.key)}>{reaction.key} {reaction.count}</button>)}</div>}
      {message.status === 'failed' && message.statusError && <div className="message-status-error" role="alert">{message.statusError}</div>}
      <div className="message-meta">
        {new Date(message.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
        {message.edited && <span>edited</span>}
        {statusLabel && <span className={`message-status-badge status-${message.status}`} aria-label={statusLabel}><Clock size={10}/> {statusLabel}</span>}
        {mine && !isPendingState && <span className={`read-receipt ${message.read ? 'is-read' : ''}`} aria-label={message.read ? 'Read' : 'Sent'}>{message.read ? '✓✓' : '✓'}</span>}
      </div>
      {isPendingState ? <div className="message-pending-actions">
        {(message.status === 'failed' || message.status === 'queued') && <button type="button" className="message-retry-btn" onClick={onRetryPending}><RotateCcw size={12}/> Retry</button>}
        {message.status !== 'cancelled' && <button type="button" className="message-cancel-btn" onClick={onCancelPending}><X size={12}/> Cancel</button>}
      </div> : <div className="message-actions">
        {selectionMode ? <input type="checkbox" aria-label={`Select message from ${new Date(message.timestamp).toLocaleString()}`} checked={selected} onChange={(event) => onSelect(event.target.checked)}/> : <>
          <button type="button" aria-label="Reply to message" title="Reply" disabled={busy} onClick={onReply}><MessageSquareReply size={13}/></button>
          {!mine && <button ref={reactionTriggerRef} type="button" aria-label="React to message" title="React" disabled={busy || !canManage} onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); if (showReactions) setShowReactions(false); else openReactionPicker({ x: rect.left, y: rect.top - 48 }) }}><Smile size={14}/></button>}
          {mine && message.kind === 'm.text' && <button type="button" aria-label="Edit message" title="Edit message" disabled={!canManage || busy} onClick={onEdit}><Pencil size={13}/></button>}
          {mine && <button type="button" aria-label="Delete message" title="Delete message" disabled={!canManage || busy} onClick={onDelete}><Trash2 size={13}/></button>}
        </>}
      </div>}
    </div>
    {(showReactions || contextPosition) && createPortal(<div className="message-menu-backdrop" onMouseDown={() => { setShowReactions(false); setShowFullReactionPicker(false); setContextPosition(null) }}>
      {showReactions && reactionPosition && <div className="reaction-picker reaction-popup" style={{ left: reactionPosition.left, top: reactionPosition.top }} onMouseDown={(event) => event.stopPropagation()}><div className="reaction-quick-list">{quickEmojis.map((emoji) => <button key={emoji} type="button" aria-label={`React ${emoji}`} disabled={busy} onClick={() => chooseReaction(emoji)}>{emoji}</button>)}<button ref={reactionMoreRef} className="reaction-more-button" type="button" aria-label="More emoji" title="More emoji" onClick={() => setShowFullReactionPicker((value) => !value)}><Plus size={15}/></button></div><AnchoredEmojiPicker open={showFullReactionPicker} anchorElement={reactionMoreRef.current ?? reactionTriggerRef.current} recentEmojis={recentEmojis} preferredSide="top" align="end" onSelectEmoji={chooseReaction} onClose={() => setShowFullReactionPicker(false)}/></div>}
      {contextPosition && <div className="message-context-menu" style={{ left: contextPosition.left, top: contextPosition.top }} onMouseDown={(event) => event.stopPropagation()}><div className="context-menu-reactions">{quickEmojis.map((emoji)=><button key={emoji} type="button" aria-label={`React ${emoji}`} disabled={busy || !canManage} onClick={()=>chooseReaction(emoji)}>{emoji}</button>)}<button type="button" aria-label="More emoji" onClick={()=>openReactionPicker({x:contextPosition.left,y:contextPosition.top+4})}><Plus size={13}/></button></div><button type="button" onClick={()=>{setContextPosition(null);onInfo()}}><Info size={14}/>Message info</button><button type="button" onClick={()=>{setContextPosition(null);onReply()}}><MessageSquareReply size={14}/>Reply</button><button type="button" onClick={()=>{setContextPosition(null);onCopy(message.body)}}><Copy size={14}/>Copy</button><button type="button" disabled={busy||!canManage} onClick={()=>openReactionPicker({x:contextPosition.left,y:contextPosition.top+4})}><Smile size={14}/>React</button>{mine&&message.kind==='m.text'&&<button type="button" disabled={!canManage||busy} onClick={()=>{setContextPosition(null);onEdit()}}><Pencil size={14}/>Edit message</button>}{mine&&<button className="context-menu-danger" type="button" disabled={!canManage||busy} onClick={()=>{setContextPosition(null);onDelete()}}><Trash2 size={14}/>Delete message</button>}</div>}
    </div>, document.body)}
  </article>
}

function ReactionEmojiChooser({ recent, query, onQueryChange, onChoose, onClose, label, compact = false }: { recent: string[]; query: string; onQueryChange: (value: string) => void; onChoose: (emoji: string) => void; onClose: () => void; label: string; compact?: boolean }) {
  const recentIds = recent.map((emoji) => Array.from(emoji).map((character) => character.codePointAt(0)?.toString(16).toUpperCase()).filter(Boolean).join('-'))
  return <div className={`reaction-emoji-chooser ${compact ? 'compact' : ''}`}>
    <div className="reaction-emoji-heading"><strong>{label}</strong><button type="button" aria-label="Close emoji picker" onClick={onClose}><X size={13}/></button></div>
    <Suspense fallback={<div className="emoji-picker-loading">Loading emoji…</div>}><EmojiPicker className="sa-chat-emoji-picker" colorScheme="dark" emojiStyle="native" height={compact ? 260 : 300} width="100%" columns={8} lazyLoadEmojis suggestedEmojis={recentIds} defaultSearchValue={query} onSearchChange={onQueryChange} onEmojiClick={(data) => onChoose(data.emoji)}/></Suspense>
  </div>
}

function AuthScreen({ busy, error, testModeEnabled, canEnableTestMode, onEnableTestMode, onSubmit }: { busy: boolean; error: string; testModeEnabled: boolean; canEnableTestMode: boolean; onEnableTestMode: () => void; onSubmit: (event: FormEvent<HTMLFormElement>) => void }) {
  const [register, setRegister] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const secureOrigin = window.isSecureContext
  const canSignIn = secureOrigin || testModeEnabled
  return <main className="auth-page"><section className="auth-card"><div className="auth-brand"><div className="brand-mark">S</div><div><strong>SA Chat</strong><small>Private conversations</small></div></div><p className="auth-eyebrow">YOUR CONVERSATIONS, YOUR SPACE</p><h1>{register ? 'Create your account' : 'Welcome back'}</h1><p className="auth-description">Use your SA Chat Matrix account. Your encryption keys stay in this browser’s crypto store.</p>{!secureOrigin && <div className="auth-error" role="alert">{testModeEnabled ? 'INSECURE LAN TEST MODE: passwords and sessions are unprotected. Use only a throwaway account on trusted Wi-Fi. Never use sensitive chats.' : canEnableTestMode ? 'This address uses plain HTTP. HTTPS is recommended. For private LAN testing only, explicitly enable the temporary test mode below.' : 'This address uses plain HTTP. HTTPS is required to protect your account and encrypted chats.'}{canEnableTestMode && <button type="button" className="http-test-toggle" onClick={onEnableTestMode}>{testModeEnabled ? 'Disable insecure test mode' : 'Enable private-LAN test mode'}</button>}</div>}<form onSubmit={onSubmit}><input type="hidden" name="mode" value={register ? 'register' : 'login'}/>{register && <label>Display name<input required name="displayName" minLength={1} maxLength={80} placeholder="Aman Singh"/></label>}<label>{register ? 'Username' : 'Username or Matrix ID'}<input required name="username" autoComplete="username" placeholder={register ? 'aman' : '@aman:chat.example.com'}/></label><label>Password<div className="auth-password-field"><input required name="password" minLength={register ? 12 : 1} maxLength={128} type={showPassword ? 'text' : 'password'} autoComplete={register ? 'new-password' : 'current-password'} placeholder={register ? 'At least 12 characters' : 'Your password'}/><button type="button" className="auth-password-toggle" aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword} onClick={() => setShowPassword((value) => !value)}>{showPassword ? <EyeOff size={16} aria-hidden="true"/> : <Eye size={16} aria-hidden="true"/>}</button></div></label>{register && <label>Invitation token<input required name="inviteToken" autoComplete="off" placeholder="Ask an SA Chat admin for a token"/></label>}<label className="auth-remember"><input type="checkbox" name="rememberMe" defaultChecked={false}/><span><strong>Remember me on this device</strong><small>Stay signed in on this device and preserve your encrypted chat session between visits.</small></span></label>{error && <div className="auth-error" role="alert">{error}</div>}<button className="auth-submit" disabled={busy || !canSignIn}>{busy ? 'Please wait…' : register ? 'Create account' : 'Sign in'} <Send size={14}/></button></form><div className="auth-switch">{register ? 'Already have an account?' : 'New to SA Chat?'} <button type="button" onClick={() => { setShowPassword(false); setRegister((value) => !value) }}>{register ? 'Sign in' : 'Create account'}</button></div><div className="auth-notice"><LockKeyhole size={15}/><span><strong>Encrypted direct rooms</strong><small>SAS device verification is available, but two-device security testing is incomplete. Do not use this build for sensitive messages.</small></span></div></section><div className="auth-foot">SA Chat <span>·</span> React + TypeScript · Matrix E2EE</div></main>
}
