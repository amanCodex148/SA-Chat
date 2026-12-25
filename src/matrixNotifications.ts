import type { MatrixEvent, Room } from 'matrix-js-sdk'

export const TYPING_EXPIRY_MS = 18_000
export const TYPING_DEBOUNCE_MS = 4_000
export const TYPING_IDLE_STOP_MS = 5_000

export type TypingParticipant = {
  userId: string
  displayName: string
  expiresAt: number
}

export type NotificationPreferences = {
  inAppEnabled: boolean
  desktopEnabled: boolean
  backgroundPushEnabled: boolean
  soundEnabled: boolean
  showMessagePreview: boolean
  mutedRoomIds: string[]
}

export type NotificationCategory =
  | 'text'
  | 'emoji'
  | 'image'
  | 'pdf'
  | 'document'
  | 'audio'
  | 'video'
  | 'file'
  | 'reply'
  | 'reaction'
  | 'edit'
  | 'redaction'

export type ClassifiedNotification = {
  kind: 'message' | 'reaction' | 'edit' | 'redaction'
  category: NotificationCategory
  eventId: string
  roomId: string
  senderId: string
  senderName: string
  title: string
  inAppBody: string
  desktopBody: string
  targetEventId?: string
  timestamp: number
}

const DEFAULT_NOTIFICATION_PREFS: NotificationPreferences = {
  inAppEnabled: false,
  desktopEnabled: false,
  backgroundPushEnabled: false,
  soundEnabled: false,
  showMessagePreview: false,
  mutedRoomIds: [],
}

const PREF_STORAGE_PREFIX = 'sa-chat.notification-prefs.'

function notificationPrefsKey(userId: string): string {
  return `${PREF_STORAGE_PREFIX}${userId}`
}

export function loadNotificationPreferences(userId: string | null | undefined, storage: Pick<Storage, 'getItem'> | null = typeof localStorage !== 'undefined' ? localStorage : null): NotificationPreferences {
  if (!userId || !storage) return { ...DEFAULT_NOTIFICATION_PREFS, mutedRoomIds: [] }
  try {
    const raw = storage.getItem(notificationPrefsKey(userId))
    if (!raw) return { ...DEFAULT_NOTIFICATION_PREFS, mutedRoomIds: [] }
    const parsed = JSON.parse(raw) as Partial<NotificationPreferences>
    return {
      inAppEnabled: typeof parsed.inAppEnabled === 'boolean' ? parsed.inAppEnabled : DEFAULT_NOTIFICATION_PREFS.inAppEnabled,
      desktopEnabled: typeof parsed.desktopEnabled === 'boolean' ? parsed.desktopEnabled : DEFAULT_NOTIFICATION_PREFS.desktopEnabled,
      backgroundPushEnabled: typeof parsed.backgroundPushEnabled === 'boolean' ? parsed.backgroundPushEnabled : DEFAULT_NOTIFICATION_PREFS.backgroundPushEnabled,
      soundEnabled: typeof parsed.soundEnabled === 'boolean' ? parsed.soundEnabled : DEFAULT_NOTIFICATION_PREFS.soundEnabled,
      showMessagePreview: typeof parsed.showMessagePreview === 'boolean' ? parsed.showMessagePreview : DEFAULT_NOTIFICATION_PREFS.showMessagePreview,
      mutedRoomIds: Array.isArray(parsed.mutedRoomIds)
        ? [...new Set(parsed.mutedRoomIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
        : [],
    }
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFS, mutedRoomIds: [] }
  }
}

export function saveNotificationPreferences(
  userId: string | null | undefined,
  prefs: NotificationPreferences,
  storage: Pick<Storage, 'setItem'> | null = typeof localStorage !== 'undefined' ? localStorage : null,
): void {
  if (!userId || !storage) return
  try {
    const sanitized: NotificationPreferences = {
      inAppEnabled: Boolean(prefs.inAppEnabled),
      desktopEnabled: Boolean(prefs.desktopEnabled),
      backgroundPushEnabled: Boolean(prefs.backgroundPushEnabled),
      soundEnabled: Boolean(prefs.soundEnabled),
      showMessagePreview: Boolean(prefs.showMessagePreview),
      mutedRoomIds: [...new Set((prefs.mutedRoomIds || []).filter((id): id is string => typeof id === 'string' && id.length > 0))],
    }
    storage.setItem(notificationPrefsKey(userId), JSON.stringify(sanitized))
  } catch {
    // Ignore storage quota errors
  }
}

export function toggleRoomMuted(prefs: NotificationPreferences, roomId: string): NotificationPreferences {
  const muted = new Set(prefs.mutedRoomIds)
  if (muted.has(roomId)) muted.delete(roomId)
  else muted.add(roomId)
  return { ...prefs, mutedRoomIds: [...muted] }
}

export function isRoomMuted(prefs: NotificationPreferences, roomId: string): boolean {
  return prefs.mutedRoomIds.includes(roomId)
}

export function pruneExpiredTypers(
  participants: readonly TypingParticipant[],
  now = Date.now(),
): TypingParticipant[] {
  return participants.filter((p) => p.expiresAt > now)
}

export function upsertTypingParticipant(
  participants: readonly TypingParticipant[],
  update: { userId: string; displayName: string; typing: boolean },
  currentUserId: string | null | undefined,
  now = Date.now(),
  ttlMs = TYPING_EXPIRY_MS,
): TypingParticipant[] {
  const active = pruneExpiredTypers(participants, now).filter(
    (p) => p.userId !== update.userId && p.userId !== currentUserId,
  )
  if (!update.typing || !update.userId || update.userId === currentUserId) {
    return active
  }
  return [
    ...active,
    {
      userId: update.userId,
      displayName: (update.displayName || update.userId).trim() || update.userId,
      expiresAt: now + ttlMs,
    },
  ]
}

export function formatTypingSummary(participants: readonly TypingParticipant[]): string {
  if (participants.length === 0) return ''
  if (participants.length === 1) {
    return `${participants[0]!.displayName} is typing…`
  }
  if (participants.length === 2) {
    return `${participants[0]!.displayName} and ${participants[1]!.displayName} are typing…`
  }
  return `${participants.length} people are typing…`
}

const EMOJI_SEGMENT_PATTERN = /^(?:[0-9#*]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D(?:\p{Extended_Pictographic}|[0-9#*]\uFE0F?\u20E3)(?:\uFE0F|\p{Emoji_Modifier})*)*)$/u

export function isEmojiOnlyText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const withoutSpaces = trimmed.replace(/\s+/g, '')
  if (!withoutSpaces) return false
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      const segments = Array.from(segmenter.segment(withoutSpaces), (item) => item.segment)
      if (segments.length === 0 || segments.length > 12) return false
      return segments.every((segment) => EMOJI_SEGMENT_PATTERN.test(segment))
    }
    const codePoints = Array.from(withoutSpaces)
    if (codePoints.length > 48) return false
    const fallbackPattern = /^(?:[0-9#*]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|\p{Extended_Pictographic}|\u200D|\uFE0F|\p{Emoji_Modifier})+$/u
    return fallbackPattern.test(withoutSpaces)
  } catch {
    return false
  }
}

function truncatePreview(text: string, maxLength = 120): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= maxLength) return singleLine
  return `${singleLine.slice(0, maxLength - 1)}…`
}

function detectDocumentKind(body: string, mimetype: string): 'pdf' | 'document' | 'file' {
  const lowerMime = mimetype.toLowerCase()
  const lowerName = body.toLowerCase()
  if (lowerMime === 'application/pdf' || lowerName.endsWith('.pdf')) {
    return 'pdf'
  }
  if (
    lowerMime.startsWith('text/')
    || lowerMime.includes('word')
    || lowerMime.includes('document')
    || lowerMime.includes('spreadsheet')
    || lowerMime.includes('presentation')
    || /\.(docx?|txt|md|csv|xlsx?|pptx?|odt|ods|odp|rtf)$/i.test(lowerName)
  ) {
    return 'document'
  }
  return 'file'
}

export function classifyMatrixNotificationEvent(
  event: MatrixEvent,
  room: Room,
  currentUserId: string,
  options: { showMessagePreview?: boolean } = {},
): ClassifiedNotification | null {
  const eventId = event.getId?.() ?? ''
  const senderId = event.getSender?.() ?? ''
  if (!eventId || !senderId || senderId === currentUserId) return null

  const type = event.getType?.() ?? ''
  if (type === 'm.typing' || type === 'm.receipt') return null
  if (type === 'm.room.encrypted' || event.isDecryptionFailure?.()) {
    // Wait for Decrypted event; never leak ciphertext or notify on undecryptable payloads
    return null
  }

  const member = room.getMember?.(senderId)
  const senderName = (member?.name || senderId).trim() || senderId
  const timestamp = event.getTs?.() || Date.now()
  const showPreview = Boolean(options.showMessagePreview)

  if (type === 'm.room.redaction') {
    const targetEventId = event.getAssociatedId?.() ?? undefined
    return {
      kind: 'redaction',
      category: 'redaction',
      eventId,
      roomId: room.roomId,
      senderId,
      senderName,
      title: senderName,
      inAppBody: '',
      desktopBody: '',
      targetEventId,
      timestamp,
    }
  }

  const content = (event.getContent?.() ?? {}) as Record<string, unknown>

  if (type === 'm.reaction') {
    const relates = content['m.relates_to'] as { rel_type?: string; key?: string; event_id?: string } | undefined
    if (relates?.rel_type !== 'm.annotation' || typeof relates.key !== 'string') return null
    const emoji = relates.key.slice(0, 12)
    return {
      kind: 'reaction',
      category: 'reaction',
      eventId,
      roomId: room.roomId,
      senderId,
      senderName,
      title: senderName,
      inAppBody: `${senderName} reacted ${emoji}`,
      desktopBody: showPreview ? `${senderName} reacted ${emoji}` : `${senderName} reacted to a message`,
      targetEventId: relates.event_id,
      timestamp,
    }
  }

  if (type !== 'm.room.message') return null

  const relatesTo = content['m.relates_to'] as {
    rel_type?: string
    event_id?: string
    'm.in_reply_to'?: { event_id?: string }
  } | undefined

  if (relatesTo?.rel_type === 'm.replace') {
    const newContent = (content['m.new_content'] ?? {}) as Record<string, unknown>
    const body = typeof newContent.body === 'string' ? newContent.body : ''
    return {
      kind: 'edit',
      category: 'edit',
      eventId,
      roomId: room.roomId,
      senderId,
      senderName,
      title: senderName,
      inAppBody: body ? `${senderName} (edited): ${truncatePreview(body)}` : `${senderName} edited a message`,
      desktopBody: showPreview && body ? `${senderName} (edited): ${truncatePreview(body)}` : `Edited message from ${senderName}`,
      targetEventId: relatesTo.event_id,
      timestamp,
    }
  }

  const msgtype = typeof content.msgtype === 'string' ? content.msgtype : 'm.text'
  const rawBody = typeof content.body === 'string' ? content.body : ''
  const info = (content.info ?? {}) as { mimetype?: unknown }
  const mimetype = typeof info.mimetype === 'string' ? info.mimetype : ''
  const isReply = Boolean(relatesTo?.['m.in_reply_to']?.event_id)

  if (msgtype === 'm.image') {
    return {
      kind: 'message',
      category: 'image',
      eventId,
      roomId: room.roomId,
      senderId,
      senderName,
      title: senderName,
      inAppBody: `${senderName} sent an image`,
      desktopBody: `${senderName} sent an image`,
      timestamp,
    }
  }
  if (msgtype === 'm.video') {
    return {
      kind: 'message',
      category: 'video',
      eventId,
      roomId: room.roomId,
      senderId,
      senderName,
      title: senderName,
      inAppBody: `${senderName} sent a video`,
      desktopBody: `${senderName} sent a video`,
      timestamp,
    }
  }
  if (msgtype === 'm.audio') {
    return {
      kind: 'message',
      category: 'audio',
      eventId,
      roomId: room.roomId,
      senderId,
      senderName,
      title: senderName,
      inAppBody: `${senderName} sent an audio message`,
      desktopBody: `${senderName} sent an audio message`,
      timestamp,
    }
  }
  if (msgtype === 'm.file') {
    const docKind = detectDocumentKind(rawBody, mimetype)
    const label = docKind === 'pdf'
      ? `${senderName} sent a PDF`
      : docKind === 'document'
        ? `${senderName} sent a document`
        : showPreview && rawBody
          ? `${senderName} sent ${truncatePreview(rawBody, 60)}`
          : `${senderName} sent an attachment`
    return {
      kind: 'message',
      category: docKind,
      eventId,
      roomId: room.roomId,
      senderId,
      senderName,
      title: senderName,
      inAppBody: label,
      desktopBody: docKind === 'pdf'
        ? `${senderName} sent a PDF`
        : docKind === 'document'
          ? `${senderName} sent a document`
          : `${senderName} sent an attachment`,
      timestamp,
    }
  }

  if (!rawBody.trim()) return null

  if (isEmojiOnlyText(rawBody)) {
    const emojiText = rawBody.trim()
    return {
      kind: 'message',
      category: 'emoji',
      eventId,
      roomId: room.roomId,
      senderId,
      senderName,
      title: senderName,
      inAppBody: `${senderName} sent an emoji ${emojiText}`,
      desktopBody: showPreview ? `${senderName} sent an emoji ${emojiText}` : `New encrypted message from ${senderName}`,
      timestamp,
    }
  }

  const preview = truncatePreview(rawBody)
  if (isReply) {
    return {
      kind: 'message',
      category: 'reply',
      eventId,
      roomId: room.roomId,
      senderId,
      senderName,
      title: senderName,
      inAppBody: `${senderName} replied: ${preview}`,
      desktopBody: showPreview ? `${senderName} replied: ${preview}` : `${senderName} replied to a message`,
      targetEventId: relatesTo?.['m.in_reply_to']?.event_id,
      timestamp,
    }
  }

  return {
    kind: 'message',
    category: 'text',
    eventId,
    roomId: room.roomId,
    senderId,
    senderName,
    title: senderName,
    inAppBody: `${senderName}: ${preview}`,
    desktopBody: showPreview ? `${senderName}: ${preview}` : `New encrypted message from ${senderName}`,
    timestamp,
  }
}

export const NOTIFICATION_DEDUPE_STORAGE_PREFIX = 'sa-chat.notified-events.'
export const DEFAULT_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000

export function notificationDedupeStorageKey(userId: string): string {
  return `${NOTIFICATION_DEDUPE_STORAGE_PREFIX}${userId}`
}

export type NotificationDeduplicatorOptions = {
  maxEntries?: number
  ttlMs?: number
  storageKey?: string
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  now?: () => number
}

export class NotificationDeduplicator {
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly storageKey?: string
  private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  private readonly now: () => number
  private readonly seen = new Map<string, number>()

  constructor(maxEntriesOrOptions: number | NotificationDeduplicatorOptions = 500) {
    if (typeof maxEntriesOrOptions === 'number') {
      this.maxEntries = maxEntriesOrOptions
      this.ttlMs = DEFAULT_DEDUPE_TTL_MS
      this.storage = null
      this.now = () => Date.now()
    } else {
      this.maxEntries = maxEntriesOrOptions.maxEntries ?? 500
      this.ttlMs = maxEntriesOrOptions.ttlMs ?? DEFAULT_DEDUPE_TTL_MS
      this.storageKey = maxEntriesOrOptions.storageKey
      this.storage = maxEntriesOrOptions.storage !== undefined
        ? maxEntriesOrOptions.storage
        : (typeof localStorage !== 'undefined' ? localStorage : null)
      this.now = maxEntriesOrOptions.now ?? (() => Date.now())
    }
    this.loadFromStorage()
  }

  private prune(currentNow = this.now()): void {
    const cutoff = currentNow - this.ttlMs
    for (const [id, ts] of this.seen.entries()) {
      if (ts < cutoff) this.seen.delete(id)
    }
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value
      if (!oldest) break
      this.seen.delete(oldest)
    }
  }

  private loadFromStorage(): void {
    if (!this.storageKey || !this.storage) return
    try {
      const raw = this.storage.getItem(this.storageKey)
      if (!raw) return
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        const ts = this.now()
        for (const item of parsed) {
          if (typeof item === 'string' && item) this.seen.set(item, ts)
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [id, ts] of Object.entries(parsed as Record<string, unknown>)) {
          if (id && typeof ts === 'number' && Number.isFinite(ts)) {
            this.seen.set(id, ts)
          }
        }
      }
      this.prune()
    } catch {
      // Ignore corrupt or unavailable storage
    }
  }

  private persist(): void {
    if (!this.storageKey || !this.storage) return
    try {
      const entries: Record<string, number> = {}
      for (const [id, ts] of this.seen.entries()) {
        entries[id] = ts
      }
      this.storage.setItem(this.storageKey, JSON.stringify(entries))
    } catch {
      // Ignore storage quota errors
    }
  }

  hasSeen(eventId: string): boolean {
    if (!eventId) return false
    const ts = this.seen.get(eventId)
    if (ts === undefined) return false
    if (this.now() - ts > this.ttlMs) {
      this.seen.delete(eventId)
      return false
    }
    return true
  }

  markSeen(eventId: string): boolean {
    if (!eventId) return false
    const currentNow = this.now()
    const existing = this.seen.get(eventId)
    if (existing !== undefined && currentNow - existing <= this.ttlMs) {
      return false
    }
    this.seen.delete(eventId)
    this.seen.set(eventId, currentNow)
    this.prune(currentNow)
    this.persist()
    return true
  }

  seedSeen(eventIds: Iterable<string>): void {
    const currentNow = this.now()
    let changed = false
    for (const eventId of eventIds) {
      if (!eventId) continue
      const existing = this.seen.get(eventId)
      if (existing !== undefined && currentNow - existing <= this.ttlMs) continue
      this.seen.set(eventId, currentNow)
      changed = true
    }
    if (changed) {
      this.prune(currentNow)
      this.persist()
    }
  }

  clear(): void {
    this.seen.clear()
    if (this.storageKey && this.storage) {
      try {
        this.storage.removeItem(this.storageKey)
      } catch {
        // Ignore storage removal errors
      }
    }
  }
}

/**
 * Determine whether a Matrix event is already covered by the user's read receipt
 * in the room's live timeline. Returns false when read state cannot be established.
 */
export function isEventAlreadyRead(
  room: Room,
  currentUserId: string,
  eventId: string,
): boolean {
  if (!eventId || !currentUserId) return false
  const readUpToEventId = typeof room.getEventReadUpTo === 'function'
    ? room.getEventReadUpTo(currentUserId)
    : null
  if (!readUpToEventId) return false
  if (eventId === readUpToEventId) return true
  const events = room.getLiveTimeline?.().getEvents?.() ?? []
  const readIdx = events.findIndex((ev) => ev.getId?.() === readUpToEventId)
  if (readIdx < 0) return false
  const eventIdx = events.findIndex((ev) => ev.getId?.() === eventId)
  if (eventIdx < 0) return false
  return eventIdx <= readIdx
}

/**
 * Guard deciding whether a Room.timeline or delayed Decrypted event represents
 * a genuinely new event eligible for notification processing.
 */
export function shouldNotifyForTimelineEvent(params: {
  initialSyncDone: boolean
  isLeader: boolean
  toStartOfTimeline?: boolean
  removed?: boolean
  liveEvent?: boolean
  isHistoricalEvent?: boolean
  alreadyRead?: boolean
}): boolean {
  if (!params.initialSyncDone || !params.isLeader) return false
  if (params.toStartOfTimeline === true) return false
  if (params.removed === true) return false
  if (params.liveEvent === false) return false
  if (params.isHistoricalEvent === true) return false
  if (params.alreadyRead === true) return false
  return true
}

/**
 * Compute authoritative unread message count for a joined room based on Matrix read receipts
 * and live timeline events, excluding own messages, edits, reactions, and redacted events.
 */
export function computeRoomUnreadCount(
  room: Room,
  currentUserId: string,
  isActivelyViewing: boolean,
): number {
  if (isActivelyViewing) return 0
  if (room.getMyMembership?.() !== 'join') return 0

  const events = room.getLiveTimeline?.().getEvents?.() ?? []
  const readUpToEventId = typeof room.getEventReadUpTo === 'function'
    ? room.getEventReadUpTo(currentUserId)
    : null

  let startIdx = 0
  if (readUpToEventId) {
    const foundIdx = events.findIndex((ev) => ev.getId?.() === readUpToEventId)
    if (foundIdx >= 0) {
      startIdx = foundIdx + 1
    } else {
      // Read receipt points to an older event outside current loaded window or server has count
      const serverCount = typeof room.getUnreadNotificationCount === 'function'
        ? room.getUnreadNotificationCount('total' as never)
        : undefined
      if (typeof serverCount === 'number' && Number.isFinite(serverCount)) {
        return Math.max(0, serverCount)
      }
    }
  } else if (typeof room.getUnreadNotificationCount === 'function') {
    const serverCount = room.getUnreadNotificationCount('total' as never)
    if (typeof serverCount === 'number' && Number.isFinite(serverCount) && serverCount > 0) {
      return serverCount
    }
  }

  let unread = 0
  for (let i = startIdx; i < events.length; i += 1) {
    const ev = events[i]!
    const sender = ev.getSender?.()
    if (!sender || sender === currentUserId) continue
    if (ev.isRedacted?.()) continue
    const type = ev.getType?.()
    if (type !== 'm.room.message' && type !== 'm.room.encrypted') continue
    const content = (ev.getContent?.() ?? {}) as { 'm.relates_to'?: { rel_type?: string } }
    if (content['m.relates_to']?.rel_type === 'm.replace') continue
    unread += 1
  }
  return unread
}

export function formatUnreadBadge(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return ''
  if (count > 99) return '99+'
  return String(Math.floor(count))
}

export function playNotificationChime(): void {
  if (typeof window === 'undefined') return
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(660, ctx.currentTime)
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.08)
    gain.gain.setValueAtTime(0.001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.18)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.19)
    osc.onended = () => { void ctx.close().catch(() => undefined) }
  } catch {
    // Ignore autoplay/AudioContext restrictions
  }
}

export function isRoomActivelyFocused(params: {
  activeRoomId: string | null | undefined
  targetRoomId: string | null | undefined
  visibilityState?: DocumentVisibilityState | string
  hasFocus?: boolean
}): boolean {
  if (!params.activeRoomId || !params.targetRoomId) return false
  if (params.activeRoomId !== params.targetRoomId) return false
  const visible = params.visibilityState === undefined ? true : params.visibilityState === 'visible'
  const focused = params.hasFocus === undefined ? visible : params.hasFocus
  return visible && focused
}

export function buildNotificationTag(roomId?: string | null, eventId?: string | null): string {
  if (eventId && eventId.trim()) return `sa-chat-event-${eventId.trim()}`
  if (roomId && roomId.trim()) return `sa-chat-room-${roomId.trim()}`
  return 'sa-chat-notification'
}

export type OsNotificationPayload = {
  title: string
  body: string
  roomId?: string
  eventId?: string
  kind?: string
  silent?: boolean
  renotify?: boolean
}

export type OsNotificationResult = {
  shown: boolean
  channel: 'service-worker' | 'notification-api' | 'none'
  reason?: string
}

export type OsNotificationEnvironment = {
  permission?: NotificationPermission | 'unsupported'
  serviceWorkerRegistration?: Pick<ServiceWorkerRegistration, 'active' | 'showNotification'> | null
  createDirectNotification?: ((title: string, options: NotificationOptions) => { onclick: ((ev: Event) => unknown) | null; close: () => void }) | null
  onFocusAndOpenRoom?: (roomId: string, eventId?: string) => void
}

/**
 * Display a genuine OS-level notification using ServiceWorkerRegistration.showNotification()
 * as the primary path and Notification API as fallback when no active Service Worker is ready.
 * Never embeds tokens, keys, or unencrypted secrets in notification data.
 */
export async function dispatchOsNotification(
  payload: OsNotificationPayload,
  env: OsNotificationEnvironment = {},
): Promise<OsNotificationResult> {
  const permission = env.permission ?? (
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  )
  if (permission !== 'granted') {
    return { shown: false, channel: 'none', reason: `permission-${permission}` }
  }

  const tag = buildNotificationTag(payload.roomId, payload.eventId)
  const roomId = payload.roomId ?? ''
  const eventId = payload.eventId ?? ''
  const options: NotificationOptions = {
    body: payload.body,
    tag,
    silent: Boolean(payload.silent),
    data: {
      roomId,
      eventId,
      kind: payload.kind ?? 'message',
    },
  }

  const reg = env.serviceWorkerRegistration
  if (reg) {
    try {
      const worker = reg.active
      if (worker && typeof MessageChannel === 'function') {
        const ack = await new Promise<{ ok?: boolean; shown?: boolean; reason?: string } | null>((resolve) => {
          const channel = new MessageChannel()
          const timer = setTimeout(() => {
            channel.port1.onmessage = null
            resolve(null)
          }, 1200)
          channel.port1.onmessage = (event) => {
            clearTimeout(timer)
            channel.port1.onmessage = null
            resolve(event.data && typeof event.data === 'object' ? event.data : null)
          }
          try {
            worker.postMessage(
              {
                type: 'SA_CHAT_SHOW_NOTIFICATION',
                payload: {
                  title: payload.title,
                  body: payload.body,
                  tag,
                  roomId,
                  eventId,
                  kind: payload.kind ?? 'message',
                  silent: Boolean(payload.silent),
                  renotify: Boolean(payload.renotify),
                },
              },
              [channel.port2],
            )
          } catch {
            clearTimeout(timer)
            resolve(null)
          }
        })
        if (ack && ack.ok) {
          return { shown: Boolean(ack.shown), channel: ack.shown ? 'service-worker' : 'none', reason: ack.reason }
        }
      }
      if (typeof reg.showNotification === 'function') {
        await reg.showNotification(payload.title, options)
        return { shown: true, channel: 'service-worker' }
      }
    } catch (error) {
      return {
        shown: false,
        channel: 'none',
        reason: error instanceof Error ? error.message : 'service-worker-showNotification-failed',
      }
    }
  }

  const createNotice = env.createDirectNotification === undefined
    ? (typeof Notification !== 'undefined'
        ? (title: string, opts: NotificationOptions) => new Notification(title, opts)
        : null)
    : env.createDirectNotification

  if (!createNotice) {
    return { shown: false, channel: 'none', reason: 'notification-api-unavailable' }
  }

  try {
    const notice = createNotice(payload.title, options)
    notice.onclick = () => {
      try {
        if (typeof window !== 'undefined') window.focus()
      } catch {
        // Ignore focus errors
      }
      if (roomId) {
        env.onFocusAndOpenRoom?.(roomId, eventId || undefined)
      }
      try {
        notice.close()
      } catch {
        // Ignore close errors
      }
    }
    return { shown: true, channel: 'notification-api' }
  } catch (error) {
    return {
      shown: false,
      channel: 'none',
      reason: error instanceof Error ? error.message : 'notification-api-failed',
    }
  }
}
