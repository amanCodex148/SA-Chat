import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent as ReactMouseEvent } from 'react'
import type * as sdk from 'matrix-js-sdk'
import { ArrowLeft, CalendarClock, Copy, File, FileText, ImagePlus, Info, LockKeyhole, LogOut, MessageCircle, MessageSquareReply, Pencil, Plus, Search, Send, ShieldCheck, Smile, Trash2, UserRound, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import type { ChatMessage, MatrixSession } from './matrixChat'
import { clearInsecureLanTestMode, enableInsecureLanTestMode, isInsecureLanTestModeEnabled, isInsecureLanTestModeSupported, isPrivateLanHost, isSecureOrTestContext } from './transportSecurity'
import { loadScheduledMessages, removeScheduledMessage, saveScheduledMessage, type ScheduledMessage } from './scheduledMessages'
import { GlassButton } from './components/liquid-glass/glass-button'
import { GlassPopover, GlassPopoverClose, GlassPopoverContent, GlassPopoverDescription, GlassPopoverTitle, GlassPopoverTrigger } from './components/liquid-glass/glass-popover'
import { DeviceVerificationDialog } from './components/DeviceVerificationDialog'
import { MatrixVerificationService, type MatrixVerificationSnapshot } from './matrixVerification'
import { MatrixSecuritySetup, type SecuritySetupPrompts, type SecuritySetupStatus } from './matrixSecuritySetup'
import { clearSecretStorageKeyStore, getSecretStorageKeyStore } from './matrixSecretStorage'
import { MatrixSecuritySetupDialog } from './components/MatrixSecuritySetupDialog'
import type { TabLeadershipRole } from './tabCoordinator'
import './device-verification.css'

const EmojiPicker = lazy(() => import('emoji-picker-react'))

type Contact = { user_id: string; display_name?: string }
const colors = ['rose', 'green', 'violet', 'blue', 'amber']
const defaultQuickReactionEmojis = ['👍', '❤️', '😂', '😮', '😢', '🙏']
const initials = (value: string) => value.split(/[\s:@]/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('') || '?'
const humanError = (error: unknown) => error instanceof Error ? error.message : 'SA Chat could not complete that request.'
function savedEmojiPreference(key: string, fallback: string[]) {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null')
    return Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string').slice(0, 16) : fallback
  } catch { return fallback }
}
function savedSession(): MatrixSession | null {
  try { const value = sessionStorage.getItem('sa-chat.matrix-session'); return value ? JSON.parse(value) as MatrixSession : null }
  catch { return null }
}
function localDateTimeValue(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function Avatar({ name, small = false }: { name: string; small?: boolean }) {
  const color = colors[(name.charCodeAt(1) || 0) % colors.length]
  return <div className={`avatar avatar-${color} ${small ? 'avatar-small' : ''}`}>{initials(name)}</div>
}
function roomTitle(room: sdk.Room, me: string) {
  if (room.name && room.name !== 'Empty Room') return room.name
  const member = room.getJoinedMembers().find((item) => item.userId !== me)
  return member?.name || member?.userId || 'Direct conversation'
}

export default function App() {
  const [session, setSession] = useState<MatrixSession | null>(() => savedSession())
  const [client, setClient] = useState<sdk.MatrixClient | null>(null)
  const [rooms, setRooms] = useState<sdk.Room[]>([])
  const [activeId, setActiveId] = useState('')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [syncStatus, setSyncStatus] = useState<'starting' | 'connected' | 'offline'>('starting')
  const [syncError, setSyncError] = useState('')
  const [typingUser, setTypingUser] = useState('')
  const [cryptoReady, setCryptoReady] = useState(false)
  const [authReady, setAuthReady] = useState(false)
  const [showNewChat, setShowNewChat] = useState(false)
  const [showAccount, setShowAccount] = useState(false)
  const [showVerificationDialog, setShowVerificationDialog] = useState(false)
  const [showSecuritySetup, setShowSecuritySetup] = useState(false)
  const [verificationBusy, setVerificationBusy] = useState(false)
  const [securitySetupBusy, setSecuritySetupBusy] = useState(false)
  const [securitySetupStatus, setSecuritySetupStatus] = useState<SecuritySetupStatus | null>(null)
  const [tabRole, setTabRole] = useState<TabLeadershipRole>('leader')
  const [verificationSnapshot, setVerificationSnapshot] = useState<MatrixVerificationSnapshot>(() => ({
    flows: [], users: [], crossSigningReady: null, secretStorageReady: null, identityExists: null,
    secureTransport: typeof window !== 'undefined' && window.isSecureContext,
  }))
  const [showKeyRecovery, setShowKeyRecovery] = useState(false)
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
  const [query, setQuery] = useState('')
  const [foundUsers, setFoundUsers] = useState<Contact[]>([])
  const [dialogError, setDialogError] = useState('')
  const [insecureTestMode, setInsecureTestMode] = useState(() => isInsecureLanTestModeEnabled())
  const [toast, setToast] = useState('')
  const [busy, setBusy] = useState(false)
  const [sending, setSending] = useState(false)
  const [uploadStatus, setUploadStatus] = useState('')
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [draft, setDraft] = useState('')
  const [filter, setFilter] = useState('')
  const [downloads, setDownloads] = useState<Record<string, string>>({})
  const [keyPassphrase, setKeyPassphrase] = useState('')
  const [keyRecoveryStatus, setKeyRecoveryStatus] = useState('')
  const downloadUrls = useRef(new Set<string>())
  const socketClient = useRef<sdk.MatrixClient | null>(null)
  const verificationServiceRef = useRef<MatrixVerificationService | null>(null)
  const securitySetupRef = useRef<MatrixSecuritySetup | null>(null)
  const coordinatorRef = useRef<import('./tabCoordinator').MatrixTabCoordinator | null>(null)
  const sessionRef = useRef<MatrixSession | null>(session)
  sessionRef.current = session
  const loggingOutRef = useRef(false)
  const autoOpenedIncomingRequests = useRef(new Set<string>())
  const activeRoomRef = useRef('')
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

  function resetWorkspace() {
    if (socketClient.current) clearSecretStorageKeyStore(socketClient.current)
    if (client) clearSecretStorageKeyStore(client)
    verificationServiceRef.current?.dispose()
    verificationServiceRef.current = null
    securitySetupRef.current = null
    activeRoomRef.current = ''
    downloadUrls.current.forEach((url) => URL.revokeObjectURL(url))
    downloadUrls.current.clear()
    setDownloads({}); setClient(null); setRooms([]); setActiveId(''); setMessages([])
    setCryptoReady(false); setSyncError(''); setMobileView('chats'); setEditingMessage(null); setDraft(''); setSelectedMessages([]); setSelectingMessages(false)
    setVerificationSnapshot({ flows: [], users: [], crossSigningReady: null, secretStorageReady: null, identityExists: null, secureTransport: typeof window !== 'undefined' && window.isSecureContext })
    setShowVerificationDialog(false)
    setShowSecuritySetup(false); setSecuritySetupStatus(null)
  }

  useEffect(() => () => downloadUrls.current.forEach((url) => URL.revokeObjectURL(url)), [])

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
    let current = true
    setScheduledMessages([])
    if (session?.userId) void loadScheduledMessages(session.userId).then((items) => { if (current) setScheduledMessages(items) }).catch((error: unknown) => { if (current) notify(humanError(error)) })
    return () => { current = false }
  }, [session?.userId])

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

  const refreshRooms = useCallback((matrix: sdk.MatrixClient) => {
    const next = matrix.getRooms().filter((room) => ['join', 'invite'].includes(room.getMyMembership()))
    setRooms(next.sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp()))
    if (!activeRoomRef.current && next.some((room) => room.getMyMembership() === 'join')) {
      const firstRoom = next.find((room) => room.getMyMembership() === 'join')!
      activeRoomRef.current = firstRoom.roomId
      setActiveId(firstRoom.roomId)
      void import('./matrixChat').then(({ roomMessages }) => setMessages(roomMessages(firstRoom)))
    }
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
    let coordinator: import('./tabCoordinator').MatrixTabCoordinator | null = null
    let refreshTimer: number | undefined
    let accountDataTimer: number | undefined
    let takeoverRetryTimer: number | undefined
    let removeRuntimeListeners: (() => void) | null = null
    let runActiveRefresh: ((force: boolean) => Promise<void>) | null = null
    let startActiveClientRef: (() => Promise<void>) | null = null

    setAuthReady(false)
    setCryptoReady(false)
    setSyncStatus('starting')
    setSyncError('')

    function stopTimers() {
      if (refreshTimer !== undefined) { window.clearTimeout(refreshTimer); refreshTimer = undefined }
      if (accountDataTimer !== undefined) { window.clearTimeout(accountDataTimer); accountDataTimer = undefined }
      if (takeoverRetryTimer !== undefined) { window.clearTimeout(takeoverRetryTimer); takeoverRetryTimer = undefined }
    }

    function teardownActiveMatrix() {
      stopTimers()
      runActiveRefresh = null
      verificationService?.dispose()
      if (verificationServiceRef.current === verificationService) verificationServiceRef.current = null
      verificationService = null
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
      const [matrixApi, { MatrixTabCoordinator }] = await Promise.all([
        import('./matrixChat'),
        import('./tabCoordinator'),
      ])
      if (!mounted) return

      const updateActiveSession = (next: MatrixSession) => {
        if (!mounted || sessionEnded) return
        sessionRef.current = next
        setSession(next)
      }

      const finishForcedSessionEnd = async (message: string, { broadcast = false }: { broadcast?: boolean } = {}) => {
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
        securitySetupRef.current = null
        await matrixApi.clearLocalSessionState(oldMatrix, sessionRef.current ?? initialSession, {
          clearScheduledMessages: false,
          clearDeviceId: true,
        })
        if (broadcast) coordinator?.broadcastSessionTerminated(message)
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
              const newIncoming = snapshot.flows.find((flow) => flow.direction === 'incoming' && !autoOpenedIncomingRequests.current.has(flow.id))
              if (newIncoming) {
                autoOpenedIncomingRequests.current.add(newIncoming.id)
                setShowVerificationDialog(true)
              }
            },
          })
          verificationServiceRef.current = verificationService
          verificationService.start()
          const secretStorageKeyStore = getSecretStorageKeyStore(connectedMatrix)
          if (!secretStorageKeyStore) throw new Error('Secret Storage callbacks are unavailable for this Matrix session.')
          const securitySetup = new MatrixSecuritySetup(connectedMatrix, latestSession.userId, secretStorageKeyStore, () => window.isSecureContext)
          securitySetupRef.current = securitySetup
          socketClient.current = connectedMatrix
          setClient(connectedMatrix)

          const scheduleRefresh = (targetSession: MatrixSession) => {
            if (!mounted || sessionEnded) return
            if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
            const delay = matrixApi.computeNextRefreshDelayMs(targetSession)
            refreshTimer = window.setTimeout(() => void runRefresh(false), delay)
          }

          const runRefresh = async (force: boolean) => {
            const currentSession = sessionRef.current
            if (!mounted || sessionEnded || !matrix || !currentSession || coordinator?.currentRole !== 'leader') return
            try {
              const next = await matrixApi.refreshMatrixSession(matrix, currentSession, {
                coordinator: coordinator ?? undefined,
                onTokenRefresh: updateActiveSession,
                force,
              })
              updateActiveSession(next)
              scheduleRefresh(next)
            } catch (error) {
              if (!mounted || sessionEnded) return
              const message = humanError(error)
              if (matrixApi.isSessionExpiredError(error)) {
                await finishForcedSessionEnd(message, { broadcast: true })
              } else {
                notify(`Could not refresh your session: ${message}`)
                refreshTimer = window.setTimeout(() => void runRefresh(false), 30_000)
              }
            }
          }
          runActiveRefresh = runRefresh

          const onSessionLoggedOut = async () => {
            if (!mounted || sessionEnded || loggingOutRef.current) return
            const currentSession = sessionRef.current
            if (matrix) {
              const recovery = await matrixApi.recoverSessionAfterLoggedOutEvent(matrix, currentSession, {
                coordinator: coordinator ?? undefined,
                onTokenRefresh: updateActiveSession,
              })
              if (recovery.recovered) {
                updateActiveSession(recovery.session)
                scheduleRefresh(recovery.session)
                return
              }
            }
            await finishForcedSessionEnd(
              'Your Matrix session expired or was signed out from another device. Please sign in again.',
              { broadcast: true },
            )
          }

          scheduleRefresh(sessionRef.current ?? latestSession)

          const observedTypingMembers = new WeakSet<sdk.RoomMember>()
          const attachRoomTyping = (room: sdk.Room) => room.getMembers().forEach((member) => {
            if (observedTypingMembers.has(member)) return
            observedTypingMembers.add(member)
            member.on(matrixApi.MatrixEvents.Typing, (_event: sdk.MatrixEvent, changedMember: sdk.RoomMember) => {
              if (!typingEnabledRef.current || changedMember.roomId !== activeRoomRef.current || changedMember.userId === latestSession.userId) return
              setTypingUser(changedMember.typing ? changedMember.name || changedMember.userId : '')
            })
          })
          let lastSyncState: sdk.SyncState | null = null
          const syncListener = (state: sdk.SyncState) => {
            if (!mounted || sessionEnded || !matrix) return
            const transition = matrixApi.deriveSyncTransitionState(lastSyncState, state, Boolean(matrix.getCrypto()))
            lastSyncState = state
            if (transition.syncStatus === 'connected') {
              setSyncStatus('connected')
              setSyncError('')
              if (transition.cryptoReady !== null) setCryptoReady(transition.cryptoReady)
              if (transition.authReady) setAuthReady(true)
              if (transition.refreshSecurityStatus) {
                void securitySetup.getStatus().then(setSecuritySetupStatus).catch(() => setSecuritySetupStatus(null))
              }
              if (transition.recoveredFromDrop && sessionRef.current && matrixApi.shouldRefreshOnReconnect(sessionRef.current)) {
                void runRefresh(false)
              }
              refreshRooms(matrix)
              matrix.getRooms().forEach(attachRoomTyping)
              const selected = matrix.getRoom(activeRoomRef.current)
              if (selected) void import('./matrixChat').then(({ roomMessages }) => setMessages(roomMessages(selected)))
            } else if (transition.syncStatus === 'offline') {
              verificationService?.reportConnectionLoss(state)
              setSyncStatus('offline')
              if (transition.cryptoReady !== null) setCryptoReady(transition.cryptoReady)
              setSyncError('The homeserver connection was interrupted. SA Chat will try to reconnect; your conversations remain on the server.')
              if (transition.authReady) setAuthReady(true)
              if (transition.terminalStop) {
                verificationService?.dispose()
                if (verificationServiceRef.current === verificationService) verificationServiceRef.current = null
                clearSecretStorageKeyStore(matrix)
                securitySetupRef.current = null
              }
            }
          }
          const updateRoom = (room: sdk.Room) => {
            if (!mounted || !matrix) return
            refreshRooms(matrix)
            if (room.roomId === activeRoomRef.current) void import('./matrixChat').then(({ roomMessages }) => setMessages(roomMessages(room)))
          }
          const roomTimelineListener = (event: sdk.MatrixEvent, room: sdk.Room) => {
            event.on(matrixApi.MatrixEvents.Decrypted, () => updateRoom(room))
            if (matrix && readReceiptsEnabledRef.current && room.roomId === activeRoomRef.current && event.getSender() !== latestSession.userId && (event.getType() === 'm.room.message' || event.getType() === 'm.room.encrypted')) {
              void matrix.sendReadReceipt(event).catch(() => undefined)
            }
            updateRoom(room)
          }
          const attachRoomTimeline = (room: sdk.Room) => {
            room.on(matrixApi.MatrixEvents.RoomTimeline, roomTimelineListener)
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
            if (type.startsWith('m.secret_storage.') || type.startsWith('m.cross_signing.')) {
              if (accountDataTimer !== undefined) window.clearTimeout(accountDataTimer)
              accountDataTimer = window.setTimeout(() => {
                accountDataTimer = undefined
                if (!mounted) return
                void securitySetup.getStatus().then(setSecuritySetupStatus).catch(() => undefined)
                void verificationService?.refreshDevices()
              }, 100)
            }
          }
          connectedMatrix.on(matrixApi.MatrixEvents.Sync, syncListener)
          connectedMatrix.on(matrixApi.MatrixEvents.Event, eventListener)
          connectedMatrix.on(matrixApi.MatrixEvents.Room, newRoomListener)
          connectedMatrix.on(matrixApi.MatrixEvents.AccountData, accountDataListener)
          connectedMatrix.on(matrixApi.MatrixEvents.SessionLoggedOut, () => void onSessionLoggedOut())
          await matrixApi.startMatrixSync(connectedMatrix)
        } catch (error) {
          if (!mounted || sessionEnded) return
          const message = humanError(error)
          setAuthReady(true)
          setSyncStatus('offline')
          setSyncError(message)
          if (matrixApi.isSessionExpiredError(error)) {
            await finishForcedSessionEnd(message, { broadcast: true })
          } else {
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
        if (matrixApi.shouldRefreshOnReconnect(currentSession)) {
          void runActiveRefresh?.(false)
        }
      }

      const onVisibilityChange = () => {
        if (document.visibilityState !== 'visible') return
        const currentSession = sessionRef.current
        if (!mounted || sessionEnded || !currentSession || coordinator?.currentRole !== 'leader') return
        if (matrix && matrixApi.shouldRefreshOnReconnect(currentSession)) {
          void runActiveRefresh?.(false)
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
          onSessionTerminated: (reason) => {
            void finishForcedSessionEnd(reason || 'Your Matrix session ended in another tab. Please sign in again.')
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
  }, [sessionIdentityKey, refreshRooms])

  useEffect(() => {
    verificationServiceRef.current?.setObservedUsers([session?.userId, peerUserId])
  }, [client, session?.userId, peerUserId])

  useEffect(() => {
    if (!client || !active || active.getMyMembership() !== 'join') { setMessages([]); setTypingUser(''); return }
    const activeTyper = active.getMembers().find((member) => member.userId !== session?.userId && member.typing)
    setTypingUser(activeTyper?.name || '')
    void import('./matrixChat').then(({ roomMessages }) => setMessages(roomMessages(active)))
    const latestEvent = [...active.getLiveTimeline().getEvents()].reverse().find((event) => event.getId() && (event.getType() === 'm.room.message' || event.getType() === 'm.room.encrypted'))
    if (readReceiptsEnabled && latestEvent && document.visibilityState === 'visible') void client.sendReadReceipt(latestEvent).catch(() => undefined)
  }, [activeId, client, active, session?.userId])

  useEffect(() => {
    const roomId = activeId
    return () => { if (client && roomId) void client.sendTyping(roomId, false, 0).catch(() => undefined) }
  }, [activeId, client])

  function notify(text: string) { setToast(text); window.setTimeout(() => setToast(''), 3200) }

  async function runVerificationAction(action: (service: MatrixVerificationService) => Promise<unknown> | void) {
    const service = verificationServiceRef.current
    if (!service) { notify('The Matrix verification service is not connected yet.'); return }
    if (!window.isSecureContext) { notify('Device verification requires a secure browser context such as HTTPS or localhost. Insecure LAN test mode cannot verify identity.'); return }
    if (syncStatus !== 'connected') { notify('Wait for SA Chat to reconnect before verifying a device.'); return }
    setVerificationBusy(true)
    try {
      await action(service)
      setVerificationSnapshot(service.getSnapshot())
      setShowVerificationDialog(true)
    } catch (error) { service.reportActionError(error); notify(humanError(error)) }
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
      const status = await setup.setup(prompts, restoreExistingKeys)
      setSecuritySetupStatus(status)
      await verificationServiceRef.current?.refreshDevices()
      const verification = verificationServiceRef.current
      if (verification) setVerificationSnapshot(verification.getSnapshot())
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
    if (!typingEnabled) return
    if (!client || !active || !canSend) return
    const roomId = active.roomId
    if (!value.trim()) { stopTyping(roomId); return }
    const now = Date.now()
    if (now - lastTypingSentAt.current >= 4_000) {
      lastTypingSentAt.current = now
      void client.sendTyping(roomId, true, 15_000).catch(() => undefined)
    }
    if (typingTimeout.current !== undefined) window.clearTimeout(typingTimeout.current)
    typingTimeout.current = window.setTimeout(() => {
      void client.sendTyping(roomId, false, 0).catch(() => undefined)
      typingTimeout.current = undefined
      lastTypingSentAt.current = 0
    }, 3_000)
  }

  function stopTyping(roomId = activeRoomRef.current) {
    if (typingTimeout.current !== undefined) window.clearTimeout(typingTimeout.current)
    typingTimeout.current = undefined
    lastTypingSentAt.current = 0
    if (client && roomId) void client.sendTyping(roomId, false, 0).catch(() => undefined)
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
      id: `scheduled-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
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
    if (!isSecureOrTestContext()) {
      setDialogError(isInsecureLanTestModeSupported() ? 'Use HTTPS to sign in. For private LAN testing only, enable the insecure test mode first.' : 'Use HTTPS to sign in. SA Chat requires a secure HTTPS connection.')
      return
    }
    const form = new FormData(event.currentTarget)
    setBusy(true); setDialogError('')
    try {
      const username = String(form.get('username') ?? '').trim()
      const password = String(form.get('password') ?? '')
      const matrixApi = await import('./matrixChat')
      const next = form.get('mode') === 'register'
        ? await matrixApi.registerMatrix(username, password, String(form.get('displayName') ?? ''), String(form.get('inviteToken') ?? ''))
        : await matrixApi.signInMatrix(username, password)
      setSession(next)
    } catch (error) { setDialogError(humanError(error)) }
    finally { setBusy(false) }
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
    activeRoomRef.current = room.roomId
    setEditingMessage(null); setReplyingTo(null); setChatSearch(''); setShowChatSearch(false); setShowEmojiPicker(false); setDraft(''); setSelectedMessages([]); setSelectingMessages(false)
    setActiveId(room.roomId)
    setMobileView('chat')
    void import('./matrixChat').then(({ roomMessages }) => setMessages(roomMessages(room)))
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
      activeRoomRef.current = roomId
      setEditingMessage(null); setReplyingTo(null); setChatSearch(''); setShowChatSearch(false); setShowEmojiPicker(false); setDraft(''); setSelectedMessages([]); setSelectingMessages(false)
      setShowNewChat(false); setQuery(''); setFoundUsers([]); setActiveId(roomId); setMessages([])
      setMobileView('chat')
    } catch (error) { setDialogError(humanError(error)) }
    finally { setBusy(false) }
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault()
    if (!client || !active || !canSend || !draft.trim() || sending) return
    stopTyping(active.roomId)
    focusComposerAfterSend.current = true
    setSending(true)
    try {
      const matrixApi = await import('./matrixChat')
      if (editingMessage) {
        await matrixApi.editEncryptedText(client, active, editingMessage.id, draft.trim())
        setEditingMessage(null)
        notify('Message edited.')
      } else await matrixApi.sendEncryptedText(client, active, draft.trim(), replyingTo?.id)
      setReplyingTo(null)
      setDraft('')
      setShowEmojiPicker(false)
    }
    catch (error) { notify(humanError(error)) }
    finally { setSending(false) }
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
      if (active) setMessages(roomMessages(active))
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

  async function sendFiles(fileList?: FileList | null) {
    const files = Array.from(fileList ?? [])
    if (!files.length || !client || !active || !canSend) return
    setSending(true)
    setUploadStatus('Preparing encrypted files…')
    let uploaded = 0
    const failures: string[] = []
    try {
      const { sendEncryptedFile } = await import('./matrixChat')
      for (const [index, file] of files.entries()) {
        setUploadStatus(`Encrypting ${file.name} (${index + 1}/${files.length})…`)
        try {
          await sendEncryptedFile(client, active, file, (loaded, total) => {
            setUploadStatus(`Uploading ${file.name} (${index + 1}/${files.length}) · ${Math.round(loaded / total * 100)}%`)
          })
          uploaded += 1
        } catch (error) { failures.push(`${file.name}: ${humanError(error)}`) }
      }
      if (failures.length) notify(`${uploaded} of ${files.length} uploaded. ${failures[0]}`)
      else notify(`${uploaded} encrypted file${uploaded === 1 ? '' : 's'} sent.`)
    } catch (error) { notify(humanError(error)) }
    finally { setSending(false); setUploadStatus(''); if (fileInput.current) fileInput.current.value = '' }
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
      setMessages(roomMessages(room))
    } catch (error) { notify(humanError(error)) }
    finally { setLoadingEarlier(false) }
  }

  async function downloadFile(message: ChatMessage) {
    if (!message.attachment) return
    if (downloads[message.id]) {
      const link = document.createElement('a'); link.href = downloads[message.id]; link.download = message.body; link.click()
      return
    }
    if (!client || !session) return
    try {
      const { decryptRoomAttachment } = await import('./matrixChat')
      const url = await decryptRoomAttachment(client, session, message.attachment)
      downloadUrls.current.add(url)
      setDownloads((previous) => ({ ...previous, [message.id]: url }))
      const link = document.createElement('a'); link.href = url; link.download = message.body; link.click()
    } catch (error) { notify(humanError(error)) }
  }

  async function logout() {
    if (loggingOutRef.current) return
    loggingOutRef.current = true
    const current = client ?? socketClient.current
    const currentSession = sessionRef.current
    const currentCoordinator = coordinatorRef.current
    setBusy(true)
    try {
      const matrixApi = await import('./matrixChat')
      if (current) {
        const result = await matrixApi.signOutMatrix(current, currentSession, {
          coordinator: currentCoordinator ?? undefined,
          clearScheduledMessages: true,
        })
        if (result.warnings.length) notify(result.warnings[0])
      } else {
        await matrixApi.clearLocalSessionState(null, currentSession, {
          clearScheduledMessages: true,
          clearDeviceId: true,
        })
        currentCoordinator?.broadcastSessionTerminated('Signed out in another tab.')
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
  const invitations = rooms.filter((room) => room.getMyMembership() === 'invite')
  const peerJoined = Boolean(active?.getJoinedMembers().some((member) => member.userId !== session?.userId))
  const canSend = Boolean(isSecureOrTestContext() && cryptoReady && active?.hasEncryptionStateEvent() && peerJoined)
  const visibleMessages = chatSearch.trim() ? messages.filter((message) => `${message.body} ${message.replyTo?.body ?? ''}`.toLowerCase().includes(chatSearch.trim().toLowerCase())) : messages

  if (!session) return <AuthScreen busy={busy} error={dialogError} testModeEnabled={insecureTestMode} canEnableTestMode={!window.isSecureContext && isInsecureLanTestModeSupported() && isPrivateLanHost()} onEnableTestMode={() => { if (isInsecureLanTestModeEnabled()) { clearInsecureLanTestMode(); setInsecureTestMode(false); setDialogError(''); return }; const enabled = enableInsecureLanTestMode(); setInsecureTestMode(enabled); setDialogError(enabled ? '' : 'Testing mode could not be enabled for this address.') }} onSubmit={authenticate}/>
  if (!authReady) return <main className="auth-loading"><div className="brand-mark">S</div><span>Opening your encrypted device…</span></main>

  return <main className="app-shell">
    <aside className={`sidebar ${mobileView === 'chat' ? 'mobile-hidden' : ''}`}>
      <div className="brand-row"><div className="brand-mark">S</div><div><div className="brand-name">SA Chat</div><div className="brand-caption">Private conversations</div></div><GlassButton material="clear" size="sm" className="icon-btn brand-menu header-glass-button" title="Start a chat" aria-label="Start a chat" onClick={() => { setShowNewChat(true); setDialogError('') }}><Plus size={18}/></GlassButton></div>
      <label className="search-box"><Search size={15}/><input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Search conversations"/><kbd>⌘ K</kbd></label>
      <div className="list-heading"><span>CHATS</span><button className="filter-btn" onClick={() => setShowNewChat(true)}>New chat</button></div>
      <nav className="conversation-list" aria-label="Conversations">
        {joinedRooms.map((room) => <button key={room.roomId} className={`conversation ${room.roomId === activeId ? 'conversation-active' : ''}`} onClick={() => void openRoom(room)}><Avatar name={roomTitle(room, session.userId)}/><span className="conversation-copy"><span className="conversation-first"><strong>{roomTitle(room, session.userId)}</strong><time>{room.getLastActiveTimestamp() ? new Date(room.getLastActiveTimestamp()).toLocaleDateString() : ''}</time></span><span className="conversation-second"><span>{room.hasEncryptionStateEvent() ? 'End-to-end encrypted' : 'Unencrypted room · sending blocked'}</span></span></span></button>)}
        {!joinedRooms.length && <div className="empty-search">{syncStatus === 'connected' ? <>No conversations yet.<button className="empty-new-chat" onClick={() => setShowNewChat(true)}>Find someone to chat with</button></> : syncError || 'Loading conversations from the homeserver…'}</div>}
        {!!invitations.length && <><div className="list-heading invite-heading"><span>INVITATIONS</span></div>{invitations.map((room) => <button key={room.roomId} className="conversation" onClick={() => void openRoom(room)}><Avatar name={roomTitle(room, session.userId)}/><span className="conversation-copy"><span className="conversation-first"><strong>{roomTitle(room, session.userId)}</strong><time>Invite</time></span><span className="conversation-second"><span>Tap to accept</span></span></span></button>)}</>}
      </nav>
      <button className="account-row" onClick={() => setShowAccount(true)}><div className="avatar avatar-self">{initials(session.userId)}</div><span><strong>{session.userId}</strong><small>Account · key recovery</small></span><LockKeyhole size={16}/></button>
    </aside>

    <section className={`chat-panel ${mobileView === 'chats' ? 'mobile-hidden' : ''}`}>
      {active && messages.some((message) => message.body.includes('Unable to decrypt: DecryptionError')) && <div className="key-recovery-alert" role="status"><span>Some messages need room keys from the device that originally decrypted them.</span><button type="button" onClick={() => { setKeyRecoveryStatus(''); setShowKeyRecovery(true) }}>Recover message keys</button></div>}
      <header className="chat-header"><button className="mobile-back-btn" aria-label="Back to chats" onClick={() => setMobileView('chats')}><ArrowLeft size={20}/></button>{active ? <div className="contact-heading"><Avatar name={roomTitle(active, session.userId)}/><div><h1>{roomTitle(active, session.userId)}</h1><div className="presence"><i className={syncStatus === 'connected' ? 'is-online' : ''}/>{syncStatus === 'connected' ? 'Connected' : syncStatus === 'starting' ? 'Connecting…' : 'Reconnecting…'}</div></div></div> : <div><h1>SA Chat</h1><div className="presence">Start a direct conversation</div></div>}<div className="header-actions"><button type="button" className="verification-header-button" aria-label="Device verification and trust" title="Device verification and trust" onClick={() => { setShowVerificationDialog(true); void verificationServiceRef.current?.refreshDevices(); void refreshSecuritySetupStatus() }}><ShieldCheck size={16} color={active?.hasEncryptionStateEvent() ? '#748c68' : '#bc8854'}/></button>{active && <><GlassButton material="clear" size="sm" className="chat-header-action chat-search-header glass-header-action" aria-label="Search this conversation" title="Search this conversation" onClick={() => setShowChatSearch((value) => !value)}><Search size={15}/></GlassButton><button className="chat-header-action" disabled={!isSecureOrTestContext() || sending} onClick={() => { setSelectingMessages((value) => !value); setSelectedMessages([]) }}>{selectingMessages ? 'Cancel' : 'Select'}</button>{selectingMessages && <button className="chat-header-action chat-delete-action" disabled={!selectedMessages.length || sending} onClick={() => { if (window.confirm(`Redact ${selectedMessages.length} selected message(s)? Uploaded encrypted files may remain on the server.`)) void deleteMessages(selectedMessages) }}><Trash2 size={14}/>{selectedMessages.length || ''}</button>}<button className="chat-header-action chat-delete-action" disabled={!isSecureOrTestContext() || busy} aria-label="Delete chat" title="Remove chat from my account" onClick={() => setConfirmDeleteChat(true)}><Trash2 size={15}/></button></>}</div></header>
      <div className="security-banner"><LockKeyhole size={15}/><span><strong>{insecureTestMode ? 'Insecure HTTP test mode' : !window.isSecureContext ? 'Secure HTTPS connection required' : active?.hasEncryptionStateEvent() ? 'End-to-end encryption is on' : 'Encrypted direct chats only'}</strong><span className="banner-separator">·</span> {insecureTestMode ? 'Your password/session are exposed on this LAN, and the page could be modified. Use only a throwaway account on trusted Wi-Fi; never send sensitive chats.' : !window.isSecureContext ? 'This HTTP address cannot safely protect account credentials or chat sessions. Sending is disabled.' : active && !peerJoined ? 'Waiting for the other person to accept the invitation before you can send.' : !cryptoReady ? 'Preparing this device’s encryption keys…' : 'SAS device verification is available, but two-device security testing is incomplete. Do not use this build for sensitive messages.'}</span></div>
      {tabRole === 'standby' && <div className="standby-banner" role="status"><span>This Matrix device session is active in another open browser tab. To protect your encrypted store and refresh tokens, syncing is paused here.</span><button type="button" className="auth-submit" onClick={() => coordinatorRef.current?.requestTakeover()}>Use in this tab</button></div>}
      {active ? <div className="timeline" key={active.roomId} ref={timelineRef} onScroll={(event) => { const element = event.currentTarget; autoScrollTimeline.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120 }}><div className="messages">{active.oldState.paginationToken !== null && <button className="load-earlier" type="button" disabled={loadingEarlier} onClick={() => void loadEarlierMessages()}>{loadingEarlier ? "Loading earlier messages…" : "Load earlier messages"}</button>}{visibleMessages.map((message) => <ChatMessageRow
          key={message.id}
          message={message}
          author={roomTitle(active, session.userId)}
          mine={message.sender === session.userId}
          selectionMode={selectingMessages}
          selected={selectedMessages.includes(message.id)}
          busy={sending}
          canManage={isSecureOrTestContext()}
          downloadedUrl={downloads[message.id]}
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
        />)}</div>{chatSearch.trim() && visibleMessages.length === 0 && messages.length > 0 && <div className="no-search-results">No messages match “{chatSearch}”.</div>}{messages.length === 0 && <div className="empty-chat"><div className="empty-chat-icon"><LockKeyhole size={20}/></div><h2>{active.hasEncryptionStateEvent() ? 'Encrypted conversation' : 'This room is not encrypted'}</h2><p>{active.hasEncryptionStateEvent() ? <>Messages are encrypted on this device before they reach the homeserver. Verify your contact’s device to confirm their identity.</> : 'SA Chat blocks sending to rooms without an encryption state.'}</p></div>}</div> : syncStatus !== 'connected' ? <div className="empty-chat"><div className="empty-chat-icon"><Search size={20}/></div><h2>Can’t load conversations</h2><p>{syncError || 'Waiting for the homeserver to finish syncing your account.'}</p></div> : <div className="empty-chat"><div className="empty-chat-icon"><Search size={20}/></div><h2>No conversations yet</h2><p>Find a person by their full Matrix ID, for example <strong>@alex:chat.example.com</strong>.</p><button className="auth-submit" onClick={() => setShowNewChat(true)}><Plus size={15}/> Find a person</button></div>}
      {showChatSearch && active && <div className="chat-search-bar"><Search size={15}/><input autoFocus value={chatSearch} onChange={(event) => setChatSearch(event.target.value)} placeholder="Search this conversation" aria-label="Search this conversation"/><span>{visibleMessages.length}/{messages.length}</span><button type="button" aria-label="Close search" onClick={() => { setShowChatSearch(false); setChatSearch('') }}><X size={15}/></button></div>}
      {replyingTo && active && <div className="reply-compose"><span><strong>Replying to {replyingTo.sender === session.userId ? 'yourself' : roomTitle(active, session.userId)}</strong><small>{replyingTo.body}</small></span><button type="button" aria-label="Cancel reply" onClick={() => setReplyingTo(null)}><X size={15}/></button></div>}
      {typingUser && active && <div className="typing-indicator" aria-live="polite"><Avatar name={typingUser} small/><div className="typing-indicator-bubble"><span>{typingUser} is typing</span><span className="typing-dots" aria-hidden="true"><i/><i/><i/></span></div></div>}
      {editingMessage && <div className="edit-banner">Editing your message<button type="button" onClick={() => { setEditingMessage(null); setDraft('') }}>Cancel</button></div>}
      <form className="composer matrix-composer" onSubmit={sendMessage}>
        <input ref={fileInput} type="file" multiple accept="image/*,video/*,audio/*,.gif,.pdf,.txt,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.rar,.7z,.csv,.odt,.ods,.odp,.rtf,.xml,.yaml,.yml,.md" className="visually-hidden-file" onChange={(event) => void sendFiles(event.target.files)}/>
        <GlassPopover>
          <GlassPopoverTrigger type="button" className="tool-btn attach-popover-trigger" title={!window.crypto?.subtle ? 'Encrypted files require HTTPS' : 'Attach encrypted files from this device'} aria-label="Attach files from this device" disabled={!canSend || sending || Boolean(editingMessage) || !window.crypto?.subtle}><File size={16}/></GlassPopoverTrigger>
          <GlassPopoverContent over="edge" side="top" align="start" className="attachment-glass-popover">
            <GlassPopoverTitle>Add attachment</GlassPopoverTitle>
            <GlassPopoverDescription>Files are encrypted before upload. Choose from this device.</GlassPopoverDescription>
            <GlassPopoverClose className="attachment-menu-action" onClick={() => openFilePicker('image/*,video/*,.gif')}><span className="attachment-menu-icon"><ImagePlus size={16}/></span>Photos & videos</GlassPopoverClose>
            <GlassPopoverClose className="attachment-menu-action" onClick={() => openFilePicker('audio/*')}><span className="attachment-menu-icon"><File size={16}/></span>Audio files</GlassPopoverClose>
            <GlassPopoverClose className="attachment-menu-action" onClick={() => openFilePicker('.pdf,.txt,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.rar,.7z,.csv,.odt,.ods,.odp,.rtf,.xml,.yaml,.yml,.md')}><span className="attachment-menu-icon"><FileText size={16}/></span>Documents & archives</GlassPopoverClose>
            <GlassPopoverClose className="attachment-menu-action" onClick={() => openFilePicker('image/*,video/*,audio/*,.gif,.pdf,.txt,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.rar,.7z,.csv,.odt,.ods,.odp,.rtf,.xml,.yaml,.yml,.md')}><span className="attachment-menu-icon"><File size={16}/></span>Browse all supported files</GlassPopoverClose>
          </GlassPopoverContent>
        </GlassPopover>
        <button type="button" className="tool-btn emoji-compose-toggle" aria-label="Choose emoji" title="Choose emoji" aria-expanded={showEmojiPicker} disabled={!canSend || sending} onMouseDown={(event) => event.preventDefault()} onClick={() => setShowEmojiPicker((value) => !value)}><Smile size={17}/></button>
        {showEmojiPicker && <div className="emoji-compose-popover" role="dialog" aria-label="Emoji picker"><div className="emoji-compose-heading"><strong>Choose emoji</strong><button type="button" aria-label="Close emoji picker" onClick={() => setShowEmojiPicker(false)}><X size={15}/></button></div><Suspense fallback={<div className="emoji-picker-loading">Loading emoji…</div>}><EmojiPicker className="sa-chat-emoji-picker" colorScheme="dark" emojiStyle="native" height={320} width="100%" columns={8} lazyLoadEmojis suggestedEmojis={recentReactionEmojis.map((emoji) => Array.from(emoji).map((character) => character.codePointAt(0)?.toString(16).toUpperCase()).filter(Boolean).join('-'))} onEmojiClick={(data) => insertChatEmoji(data.emoji)}/></Suspense></div>}
        <textarea ref={draftInput} value={draft} onChange={(event) => updateDraft(event.target.value)} placeholder={editingMessage ? 'Edit your message…' : !cryptoReady ? 'Preparing encrypted device…' : active && !peerJoined ? 'Waiting for the other person to join…' : canSend ? 'Write an encrypted message…' : 'Select an encrypted conversation'} disabled={!canSend || sending} rows={1} onKeyDown={(event) => { if (event.key === 'Enter' && sendOnEnter && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit() } }}/>
        <span className={`composer-hint ${uploadStatus ? 'uploading' : ''}`} aria-live="polite">{uploadStatus || 'Enter to send · Shift + Enter for a new line'}</span>
        <GlassButton type="button" material="clear" size="sm" className="schedule-send-btn glass-schedule-button" disabled={!canSend || !draft.trim() || sending || Boolean(editingMessage) || !window.crypto?.subtle || !window.indexedDB} aria-label="Schedule message" title={!window.crypto?.subtle ? 'Secure browser storage is required to schedule messages' : 'Schedule message'} onClick={() => { setScheduleAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000))); setShowScheduleDialog(true) }}><CalendarClock size={17}/></GlassButton>
        <GlassButton type="submit" material="tinted" size="sm" className="send-btn send-icon-only glass-send-button" disabled={!canSend || !draft.trim() || sending} aria-label={editingMessage ? 'Save edited message' : 'Send encrypted message'} title={editingMessage ? 'Save message' : 'Send message'}>{sending ? <LockKeyhole size={17}/> : <Send size={18}/>}</GlassButton>
      </form>
      {showScheduleDialog && active && <div className="modal-scrim schedule-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setShowScheduleDialog(false) }}><section className="schedule-modal" role="dialog" aria-modal="true" aria-labelledby="schedule-title"><div className="modal-heading"><div><span>SCHEDULED ON THIS DEVICE</span><h2 id="schedule-title">Schedule message</h2></div><button type="button" className="icon-btn" aria-label="Close schedule dialog" disabled={busy} onClick={() => setShowScheduleDialog(false)}><X size={17}/></button></div><p className="schedule-notice">The message is encrypted in local browser storage and sent when this app is open and connected. If the due time passes while you’re away, it sends after you return online.</p><form className="schedule-form" onSubmit={(event) => void scheduleCurrentMessage(event)}><label>Date and time<input type="datetime-local" required min={localDateTimeValue(new Date(Date.now() + 60_000))} value={scheduleAt} onChange={(event) => setScheduleAt(event.target.value)}/></label><div className="schedule-preview"><small>Message preview</small><p>{draft}</p></div><div className="schedule-actions"><button type="button" className="chat-header-action" disabled={busy} onClick={() => setShowScheduleDialog(false)}>Cancel</button><button type="submit" className="auth-submit" disabled={busy || !draft.trim()}><Send size={15}/> {busy ? 'Scheduling…' : 'Schedule message'}</button></div></form><div className="scheduled-list"><h3>Pending in this chat</h3>{scheduledMessages.filter((message) => message.userId === session.userId && message.roomId === active.roomId).map((message)=><div className="scheduled-item" key={message.id}><span><time>{new Date(message.sendAt).toLocaleString()}</time><small>{message.body}</small></span><button type="button" aria-label="Cancel scheduled message" disabled={busy} onClick={()=>void cancelScheduledMessage(message)}><X size={14}/></button></div>)}{!scheduledMessages.some((message)=>message.userId===session.userId&&message.roomId===active.roomId)&&<p className="scheduled-empty">No messages scheduled in this chat.</p>}</div></section></div>}
    </section>

    <nav className={`mobile-nav ${mobileView === 'chat' ? 'mobile-nav-hidden' : ''}`} aria-label="Main navigation">
      <button className="mobile-nav-item mobile-nav-active" aria-current="page" onClick={() => setMobileView('chats')}><MessageCircle size={20}/><span>Chats</span></button>
      <button className="mobile-nav-item mobile-nav-new" onClick={() => { setShowNewChat(true); setDialogError('') }}><span className="mobile-nav-plus"><Plus size={20}/></span><span>New chat</span></button>
      <button className="mobile-nav-item" onClick={() => setShowAccount(true)}><UserRound size={20}/><span>Account</span></button>
    </nav>

    {showNewChat && <div className="modal-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowNewChat(false) }}><section className="new-chat-modal" role="dialog" aria-modal="true" aria-labelledby="new-chat-title"><div className="modal-heading"><div><span>NEW ENCRYPTED CONVERSATION</span><h2 id="new-chat-title">Find a person</h2></div><button className="icon-btn" aria-label="Close" onClick={() => setShowNewChat(false)}><X size={17}/></button></div><p>Search with the exact Matrix ID. SA Chat will invite them to a private encrypted room.</p><form className="contact-search-form" onSubmit={findUser}><input required value={query} onChange={(event) => { setQuery(event.target.value); setFoundUsers([]); setDialogError('') }} placeholder="@person:chat.example.com"/><button className="auth-submit" disabled={busy}><Search size={14}/> Search</button></form>{dialogError && <div className="auth-error" role="alert">{dialogError}</div>}{foundUsers.map((contact) => <div className="found-contact" key={contact.user_id}><Avatar name={contact.display_name || contact.user_id}/><div><strong>{contact.display_name || contact.user_id}</strong><small>{contact.user_id}</small></div><button className="auth-submit" disabled={busy} onClick={() => void startChat(contact)}>{busy ? 'Opening…' : 'Start chat'}</button></div>)}<div className="modal-security"><LockKeyhole size={14}/><span>The room is created with Matrix Megolm encryption. The other person must accept the invitation.</span></div></section></div>}
    {confirmDeleteChat && <div className="modal-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setConfirmDeleteChat(false) }}><section className="confirm-modal" role="dialog" aria-modal="true" aria-labelledby="delete-chat-title"><div className="modal-heading"><div><span>REMOVE CONVERSATION</span><h2 id="delete-chat-title">Delete this chat?</h2></div><button className="icon-btn" aria-label="Cancel" onClick={() => setConfirmDeleteChat(false)}><X size={17}/></button></div><p>This leaves the Matrix room and removes it from your account. It does not delete the other person’s copy or erase the room from the homeserver.</p><div className="confirm-actions"><button type="button" className="chat-header-action" disabled={busy} onClick={() => setConfirmDeleteChat(false)}>Cancel</button><button type="button" className="auth-submit danger-submit" disabled={busy} onClick={() => void removeChat()}>{busy ? 'Removing…' : 'Leave and remove chat'}</button></div></section></div>}    {showAccount && <div className="modal-scrim account-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowAccount(false) }}><section className="account-modal" role="dialog" aria-modal="true" aria-labelledby="account-title"><div className="modal-heading"><div><span>YOUR SA CHAT PROFILE</span><h2 id="account-title">Account</h2></div><button className="icon-btn" aria-label="Close account" onClick={() => setShowAccount(false)}><X size={17}/></button></div><div className="account-profile"><Avatar name={session.userId}/><strong>{session.userId}</strong><small>Matrix account</small></div><div className="account-security"><LockKeyhole size={16}/><span><strong>Encrypted chats</strong><small>Device verification requires an explicit SAS comparison. This build is not cleared for sensitive chats.</small></span></div><div className="verification-account-actions"><button type="button" className="chat-header-action" onClick={() => { setShowAccount(false); setShowVerificationDialog(true); void verificationServiceRef.current?.refreshDevices(); void refreshSecuritySetupStatus() }}>Devices & verification</button><button type="button" className="chat-header-action" onClick={() => { setShowAccount(false); setKeyRecoveryStatus(''); setShowKeyRecovery(true) }}>Recover message keys</button></div><button className="auth-submit account-signout" onClick={() => { setShowAccount(false); void logout() }}><LogOut size={15}/> Sign out</button></section></div>}
    {showKeyRecovery && <div className="modal-scrim account-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setShowKeyRecovery(false) }}><section className="account-modal key-recovery-modal" role="dialog" aria-modal="true" aria-labelledby="key-recovery-title"><div className="modal-heading"><div><span>DEVICE ENCRYPTION</span><h2 id="key-recovery-title">Recover chat history</h2></div><button className="icon-btn" aria-label="Close key recovery" disabled={busy} onClick={() => setShowKeyRecovery(false)}><X size={17}/></button></div><p>These messages were encrypted for another device. If you can still open SA Chat on the browser or device that could read them, export its room keys there, then import that file here using the same passphrase.</p><label className="key-recovery-passphrase">Export passphrase<input type="password" minLength={12} autoComplete="new-password" value={keyPassphrase} onChange={(event) => setKeyPassphrase(event.target.value)} placeholder="At least 12 characters"/></label><div className="chat-settings-section"><h3>Chat settings</h3><label className="setting-toggle"><span>Typing indicators</span><input type="checkbox" checked={typingEnabled} onChange={(event) => setTypingEnabled(event.target.checked)}/></label><label className="setting-toggle"><span>Press Enter to send</span><input type="checkbox" checked={sendOnEnter} onChange={(event) => setSendOnEnter(event.target.checked)}/></label><label className="setting-toggle"><span>Send read receipts</span><input type="checkbox" checked={readReceiptsEnabled} onChange={(event) => setReadReceiptsEnabled(event.target.checked)}/></label></div><div className="chat-settings-section"><h3>Quick reactions</h3><p className="reaction-settings-help">Choose up to 8 emoji to show in the reaction menu. Your choices and recent reactions stay in this browser.</p><div className="reaction-settings-list">{quickReactionEmojis.map((emoji,index)=><span className="reaction-setting-item" key={`${emoji}-${index}`}><button type="button" title="Replace emoji" onClick={()=>{setReactionSearch('');setReactionEditSlot(index)}}>{emoji}</button><button type="button" aria-label={`Remove ${emoji}`} onClick={()=>setQuickReactionEmojis((items)=>items.filter((_,itemIndex)=>itemIndex!==index))}><X size={12}/></button></span>)}</div><div className="reaction-settings-actions"><button type="button" className="chat-header-action" disabled={quickReactionEmojis.length>=8} onClick={()=>{setReactionSearch('');setReactionEditSlot(-1)}}><Plus size={13}/> Add emoji</button><button type="button" className="chat-header-action" onClick={()=>setQuickReactionEmojis(defaultQuickReactionEmojis)}>Reset defaults</button></div>{reactionEditSlot!==null&&<ReactionEmojiChooser recent={recentReactionEmojis} query={reactionSearch} onQueryChange={setReactionSearch} onChoose={chooseQuickReactionEmoji} onClose={()=>setReactionEditSlot(null)} label="Choose a quick reaction"/>}</div><input ref={keyImportInput} className="visually-hidden-file" type="file" accept=".json,application/json" onChange={(event) => void importRoomKeyFile(event.target.files?.[0])}/><div className="key-recovery-actions"><button type="button" className="chat-header-action" disabled={busy || keyPassphrase.trim().length < 12} onClick={() => void exportRoomKeys()}>Export keys from this device</button><button type="button" className="auth-submit" disabled={busy || keyPassphrase.trim().length < 12} onClick={() => keyImportInput.current?.click()}>Import key file</button></div>{keyRecoveryStatus && <div className="key-recovery-status" role="status">{keyRecoveryStatus}</div>}<div className="account-security"><LockKeyhole size={16}/><span><strong>Keep recovery data private</strong><small>The downloaded file is encrypted with your passphrase. SA Chat cannot recover keys if you lose both the original device and its export.</small></span></div><button className="auth-submit account-signout" disabled={busy} onClick={() => { setShowKeyRecovery(false); void logout() }}><LogOut size={15}/> Sign out</button></section></div>}
    {showVerificationDialog && <DeviceVerificationDialog
      open={showVerificationDialog}
      snapshot={verificationSnapshot}
      securitySetupStatus={securitySetupStatus}
      ownUserId={session.userId}
      peerUserId={peerJoined ? peerUserId : undefined}
      peerRoomId={active && peerUserId && active.getMyMembership() === 'join' && active.hasEncryptionStateEvent() && peerJoined ? active.roomId : undefined}
      connected={syncStatus === 'connected'}
      busy={verificationBusy}
      onClose={() => setShowVerificationDialog(false)}
      onRefresh={() => { const service = verificationServiceRef.current; if (service) void service.refreshDevices(); void refreshSecuritySetupStatus() }}
      onOpenSecuritySetup={() => { setShowVerificationDialog(false); setShowSecuritySetup(true); void refreshSecuritySetupStatus() }}
      onRequestOwn={() => void runVerificationAction((service) => service.requestOwnUserVerification())}
      onRequestDevice={(userId, deviceId) => void runVerificationAction((service) => service.requestDeviceVerification(userId, deviceId))}
      onRequestPeer={(userId, roomId) => void runVerificationAction((service) => service.requestVerificationDM(userId, roomId))}
      onRenameDevice={async (deviceId, displayName) => {
        const service = verificationServiceRef.current
        if (!service || !window.isSecureContext || syncStatus !== 'connected') {
          throw new Error('Wait for a secure, connected Matrix session before renaming devices.')
        }
        setVerificationBusy(true)
        try {
          await service.renameDevice(deviceId, displayName)
          setVerificationSnapshot(service.getSnapshot())
          notify('Device name updated.')
        } finally {
          setVerificationBusy(false)
        }
      }}
      onRevokeDevice={async (deviceId, requestPassword) => {
        const service = verificationServiceRef.current
        if (!service || !window.isSecureContext || syncStatus !== 'connected') {
          throw new Error('Wait for a secure, connected Matrix session before revoking devices.')
        }
        setVerificationBusy(true)
        try {
          const outcome = await service.revokeDevice(deviceId, requestPassword)
          if (outcome.revokedCurrentDevice) {
            const current = client ?? socketClient.current
            const currentSession = sessionRef.current
            const matrixApi = await import('./matrixChat')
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
            setVerificationSnapshot(service.getSnapshot())
            notify('Device revoked. Its active Matrix session has been terminated.')
          }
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
    />}
    {toast && <div className="toast" role="status">{toast}</div>}
  </main>
}

type MessageRowProps = {
  message: ChatMessage; author: string; mine: boolean; selectionMode: boolean; selected: boolean
  busy: boolean; canManage: boolean; downloadedUrl?: string; onSelect: (selected: boolean) => void
  quickEmojis: string[]; recentEmojis: string[]
  onReply: () => void; onEdit: () => void; onDelete: () => void; onReact: (emoji: string) => void; onCopy: (text: string) => void; onInfo: () => void; onOpenAttachment: () => void
}

function ChatMessageRow({ message, author, mine, selectionMode, selected, busy, canManage, downloadedUrl, quickEmojis, recentEmojis, onSelect, onReply, onEdit, onDelete, onReact, onCopy, onInfo, onOpenAttachment }: MessageRowProps) {
  const [showReactions, setShowReactions] = useState(false)
  const [showFullReactionPicker, setShowFullReactionPicker] = useState(false)
  const [reactionSearch, setReactionSearch] = useState('')
  const [reactionPosition, setReactionPosition] = useState<{ left: number; top: number } | null>(null)
  const [contextPosition, setContextPosition] = useState<{ left: number; top: number } | null>(null)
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
    if (selectionMode) return
    setShowReactions(false)
    setContextPosition({ left: Math.max(8, Math.min(event.clientX, window.innerWidth - 220)), top: Math.max(8, Math.min(event.clientY, window.innerHeight - 340)) })
  }
  function chooseReaction(emoji: string) { onReact(emoji); setShowReactions(false); setShowFullReactionPicker(false); setContextPosition(null) }
  return <article className={`message-row ${mine ? 'mine' : ''}`} onContextMenu={openContextMenu}>
    {!mine && <Avatar name={author} small/>}
    <div className="message-stack">
      {!mine && <span className="message-author">{author}</span>}
      <div className="bubble">
        {message.replyTo && <blockquote className="reply-quote"><strong>{message.replyTo.sender.split(':')[0].replace(/^@/, '')}</strong><span>{message.replyTo.body}</span></blockquote>}
        <span>{message.body}</span>
        {message.attachment && <><button className="attachment-open" disabled={busy || !window.crypto?.subtle} onClick={onOpenAttachment}><File size={14}/>{downloadedUrl ? 'Decrypt again' : 'Decrypt & download'}</button>
          {downloadedUrl && message.kind === 'm.image' && <img className="attachment-preview" src={downloadedUrl} alt={message.body}/>}
          {downloadedUrl && message.kind === 'm.video' && <video className="attachment-preview" src={downloadedUrl} controls/>}
          {downloadedUrl && message.kind === 'm.audio' && <audio className="attachment-audio" src={downloadedUrl} controls/>}</>}
      </div>
      {!!message.reactions?.length && <div className="reaction-list">{message.reactions.map((reaction) => <button key={reaction.key} type="button" className={`reaction-chip ${reaction.mine ? 'reaction-mine' : ''}`} disabled={busy || !canManage} onClick={() => onReact(reaction.key)}>{reaction.key} {reaction.count}</button>)}</div>}
      <div className="message-meta">{new Date(message.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}{message.edited && <span>edited</span>}{mine && <span className={`read-receipt ${message.read ? 'is-read' : ''}`} aria-label={message.read ? 'Read' : 'Sent'}>{message.read ? '✓✓' : '✓'}</span>}</div>
      <div className="message-actions">
        {selectionMode ? <input type="checkbox" aria-label={`Select message from ${new Date(message.timestamp).toLocaleString()}`} checked={selected} onChange={(event) => onSelect(event.target.checked)}/> : <>
          <button type="button" aria-label="Reply to message" title="Reply" disabled={busy} onClick={onReply}><MessageSquareReply size={13}/></button>
          {!mine && <button type="button" aria-label="React to message" title="React" disabled={busy || !canManage} onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); if (showReactions) setShowReactions(false); else openReactionPicker({ x: rect.left, y: rect.top - 48 }) }}><Smile size={14}/></button>}
          {mine && message.kind === 'm.text' && <button type="button" aria-label="Edit message" title="Edit message" disabled={!canManage || busy} onClick={onEdit}><Pencil size={13}/></button>}
          {mine && <button type="button" aria-label="Delete message" title="Delete message" disabled={!canManage || busy} onClick={onDelete}><Trash2 size={13}/></button>}
        </>}
      </div>
    </div>
    {(showReactions || contextPosition) && createPortal(<div className="message-menu-backdrop" onMouseDown={() => { setShowReactions(false); setShowFullReactionPicker(false); setContextPosition(null) }}>
      {showReactions && reactionPosition && <div className={`reaction-picker reaction-popup ${showFullReactionPicker ? 'expanded' : ''}`} style={{ left: reactionPosition.left, top: reactionPosition.top }} onMouseDown={(event) => event.stopPropagation()}><div className="reaction-quick-list">{quickEmojis.map((emoji) => <button key={emoji} type="button" aria-label={`React ${emoji}`} disabled={busy} onClick={() => chooseReaction(emoji)}>{emoji}</button>)}<button className="reaction-more-button" type="button" aria-label="More emoji" title="More emoji" onClick={() => setShowFullReactionPicker((value) => !value)}><Plus size={15}/></button></div>{showFullReactionPicker&&<ReactionEmojiChooser recent={recentEmojis} query={reactionSearch} onQueryChange={setReactionSearch} onChoose={chooseReaction} onClose={()=>setShowFullReactionPicker(false)} label="Choose emoji" compact/>}</div>}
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
  const secureOrigin = window.isSecureContext
  const canSignIn = secureOrigin || testModeEnabled
  return <main className="auth-page"><section className="auth-card"><div className="auth-brand"><div className="brand-mark">S</div><div><strong>SA Chat</strong><small>Private conversations</small></div></div><p className="auth-eyebrow">YOUR CONVERSATIONS, YOUR SPACE</p><h1>{register ? 'Create your account' : 'Welcome back'}</h1><p className="auth-description">Use your SA Chat Matrix account. Your encryption keys stay in this browser’s crypto store.</p>{!secureOrigin && <div className="auth-error" role="alert">{testModeEnabled ? 'INSECURE LAN TEST MODE: passwords and sessions are unprotected. Use only a throwaway account on trusted Wi-Fi. Never use sensitive chats.' : canEnableTestMode ? 'This address uses plain HTTP. HTTPS is recommended. For private LAN testing only, explicitly enable the temporary test mode below.' : 'This address uses plain HTTP. HTTPS is required to protect your account and encrypted chats.'}{canEnableTestMode && <button type="button" className="http-test-toggle" onClick={onEnableTestMode}>{testModeEnabled ? 'Disable insecure test mode' : 'Enable private-LAN test mode'}</button>}</div>}<form onSubmit={onSubmit}><input type="hidden" name="mode" value={register ? 'register' : 'login'}/>{register && <label>Display name<input required name="displayName" minLength={1} maxLength={80} placeholder="Alex Morgan"/></label>}<label>Username or Matrix ID<input required name="username" autoComplete="username" placeholder={register ? 'alex' : '@alex:chat.example.com'}/></label><label>Password<input required name="password" minLength={register ? 12 : 1} maxLength={128} type="password" autoComplete={register ? 'new-password' : 'current-password'} placeholder={register ? 'At least 12 characters' : 'Your password'}/></label>{register && <label>Invitation token<input required name="inviteToken" autoComplete="off" placeholder="Ask an SA Chat admin for a token"/></label>}{error && <div className="auth-error" role="alert">{error}</div>}<button className="auth-submit" disabled={busy || !canSignIn}>{busy ? 'Please wait…' : register ? 'Create account' : 'Sign in'} <Send size={14}/></button></form><div className="auth-switch">{register ? 'Already have an account?' : 'New to SA Chat?'} <button onClick={() => setRegister((value) => !value)}>{register ? 'Sign in' : 'Create account'}</button></div><div className="auth-notice"><LockKeyhole size={15}/><span><strong>Encrypted direct rooms</strong><small>SAS device verification is available, but two-device security testing is incomplete. Do not use this build for sensitive messages.</small></span></div></section><div className="auth-foot">SA Chat <span>·</span> React + TypeScript · Matrix E2EE</div></main>
}
