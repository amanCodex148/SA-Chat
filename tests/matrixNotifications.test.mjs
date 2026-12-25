import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  classifyMatrixNotificationEvent,
  computeRoomUnreadCount,
  formatTypingSummary,
  formatUnreadBadge,
  isEmojiOnlyText,
  isEventAlreadyRead,
  isRoomMuted,
  loadNotificationPreferences,
  NotificationDeduplicator,
  notificationDedupeStorageKey,
  pruneExpiredTypers,
  saveNotificationPreferences,
  shouldNotifyForTimelineEvent,
  toggleRoomMuted,
  upsertTypingParticipant,
} from '../src/matrixNotifications.ts'
import { MatrixTabCoordinator } from '../src/tabCoordinator.ts'

const ME = '@me:example.test'
const ALEX = '@alex:example.test'
const SAM = '@sam:example.test'
const PAT = '@pat:example.test'

function createFakeStorage() {
  const map = new Map()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
  }
}

function createFakeRoom(roomId, events = [], readUpToId = null) {
  const members = new Map([
    [ME, { userId: ME, name: 'Me' }],
    [ALEX, { userId: ALEX, name: 'Alex' }],
    [SAM, { userId: SAM, name: 'Sam' }],
  ])
  return {
    roomId,
    getMyMembership: () => 'join',
    getMember: (id) => members.get(id) ?? null,
    getEventReadUpTo: () => readUpToId,
    getLiveTimeline: () => ({ getEvents: () => events }),
  }
}

function fakeEvent({
  id,
  sender = ALEX,
  type = 'm.room.message',
  content = {},
  ts = 1000,
  decryptionFailure = false,
  redacted = false,
  associatedId = undefined,
}) {
  return {
    getId: () => id,
    getSender: () => sender,
    getType: () => type,
    getContent: () => content,
    getTs: () => ts,
    isDecryptionFailure: () => decryptionFailure,
    isRedacted: () => redacted,
    getAssociatedId: () => associatedId,
  }
}

test('typing participant tracking excludes own user, supports multiple users, formats summary, and expires stale typers', () => {
  const now = 10_000
  let typers = []

  // Own user excluded
  typers = upsertTypingParticipant(typers, { userId: ME, displayName: 'Me', typing: true }, ME, now)
  assert.equal(typers.length, 0)
  assert.equal(formatTypingSummary(typers), '')

  // Single typer
  typers = upsertTypingParticipant(typers, { userId: ALEX, displayName: 'Alex', typing: true }, ME, now, 5000)
  assert.equal(formatTypingSummary(typers), 'Alex is typing…')

  // Two typers
  typers = upsertTypingParticipant(typers, { userId: SAM, displayName: 'Sam', typing: true }, ME, now + 1000, 5000)
  assert.equal(formatTypingSummary(typers), 'Alex and Sam are typing…')

  // Three typers
  typers = upsertTypingParticipant(typers, { userId: PAT, displayName: 'Pat', typing: true }, ME, now + 2000, 5000)
  assert.equal(formatTypingSummary(typers), '3 people are typing…')

  // Alex stops typing
  typers = upsertTypingParticipant(typers, { userId: ALEX, displayName: 'Alex', typing: false }, ME, now + 2500, 5000)
  assert.equal(formatTypingSummary(typers), 'Sam and Pat are typing…')

  // Stale expiry
  const afterExpiry = pruneExpiredTypers(typers, now + 6500)
  assert.equal(afterExpiry.length, 1)
  assert.equal(formatTypingSummary(afterExpiry), 'Pat is typing…')
})

test('classifyMatrixNotificationEvent categorizes text, emoji, media, PDFs, documents, replies, reactions, edits, redactions, and hides ciphertext', () => {
  const room = createFakeRoom('!room:example.test')

  // Own message ignored
  assert.equal(classifyMatrixNotificationEvent(fakeEvent({ id: '$1', sender: ME, content: { msgtype: 'm.text', body: 'hi' } }), room, ME), null)
  // Undecrypted / failed decryption ignored without leaking payload
  assert.equal(classifyMatrixNotificationEvent(fakeEvent({ id: '$2', type: 'm.room.encrypted', content: { ciphertext: 'secret' } }), room, ME), null)
  assert.equal(classifyMatrixNotificationEvent(fakeEvent({ id: '$3', decryptionFailure: true, content: { body: '** Unable to decrypt **' } }), room, ME), null)

  // Text with privacy default (desktopBody hides plaintext)
  const textHidden = classifyMatrixNotificationEvent(
    fakeEvent({ id: '$4', content: { msgtype: 'm.text', body: 'Hey, are you available?' } }),
    room,
    ME,
    { showMessagePreview: false },
  )
  assert.equal(textHidden?.inAppBody, 'Alex: Hey, are you available?')
  assert.equal(textHidden?.desktopBody, 'New encrypted message from Alex')

  // Text with preview enabled
  const textShown = classifyMatrixNotificationEvent(
    fakeEvent({ id: '$5', content: { msgtype: 'm.text', body: 'Hey, are you available?' } }),
    room,
    ME,
    { showMessagePreview: true },
  )
  assert.equal(textShown?.desktopBody, 'Alex: Hey, are you available?')

  // Emoji-only
  assert.equal(isEmojiOnlyText('😊'), true)
  assert.equal(isEmojiOnlyText('Hello 😊'), false)
  const emoji = classifyMatrixNotificationEvent(
    fakeEvent({ id: '$6', content: { msgtype: 'm.text', body: '😊' } }),
    room,
    ME,
  )
  assert.equal(emoji?.category, 'emoji')
  assert.equal(emoji?.inAppBody, 'Alex sent an emoji 😊')

  // Image, PDF, Document, Audio, Video
  assert.equal(classifyMatrixNotificationEvent(fakeEvent({ id: '$7', content: { msgtype: 'm.image', body: 'photo.png' } }), room, ME)?.inAppBody, 'Alex sent an image')
  assert.equal(classifyMatrixNotificationEvent(fakeEvent({ id: '$8', content: { msgtype: 'm.file', body: 'contract.pdf', info: { mimetype: 'application/pdf' } } }), room, ME)?.inAppBody, 'Alex sent a PDF')
  assert.equal(classifyMatrixNotificationEvent(fakeEvent({ id: '$9', content: { msgtype: 'm.file', body: 'notes.docx' } }), room, ME)?.inAppBody, 'Alex sent a document')
  assert.equal(classifyMatrixNotificationEvent(fakeEvent({ id: '$10', content: { msgtype: 'm.audio', body: 'voice.ogg' } }), room, ME)?.inAppBody, 'Alex sent an audio message')
  assert.equal(classifyMatrixNotificationEvent(fakeEvent({ id: '$11', content: { msgtype: 'm.video', body: 'clip.mp4' } }), room, ME)?.inAppBody, 'Alex sent a video')

  // Reply, Reaction, Edit, Redaction
  const reply = classifyMatrixNotificationEvent(
    fakeEvent({ id: '$12', content: { msgtype: 'm.text', body: 'Sounds good', 'm.relates_to': { 'm.in_reply_to': { event_id: '$4' } } } }),
    room,
    ME,
  )
  assert.equal(reply?.category, 'reply')
  assert.equal(reply?.inAppBody, 'Alex replied: Sounds good')

  const reaction = classifyMatrixNotificationEvent(
    fakeEvent({ id: '$13', type: 'm.reaction', content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$4', key: '👍' } } }),
    room,
    ME,
  )
  assert.equal(reaction?.kind, 'reaction')
  assert.equal(reaction?.inAppBody, 'Alex reacted 👍')

  const edit = classifyMatrixNotificationEvent(
    fakeEvent({ id: '$14', content: { msgtype: 'm.text', body: '* updated', 'm.relates_to': { rel_type: 'm.replace', event_id: '$4' }, 'm.new_content': { body: 'Updated text' } } }),
    room,
    ME,
  )
  assert.equal(edit?.kind, 'edit')

  const redaction = classifyMatrixNotificationEvent(
    fakeEvent({ id: '$15', type: 'm.room.redaction', associatedId: '$4' }),
    room,
    ME,
  )
  assert.equal(redaction?.kind, 'redaction')
  assert.equal(redaction?.targetEventId, '$4')
})

test('NotificationDeduplicator deduplicates event IDs and bounds size', () => {
  const dedupe = new NotificationDeduplicator(3)
  assert.equal(dedupe.markSeen('$1'), true)
  assert.equal(dedupe.markSeen('$1'), false)
  assert.equal(dedupe.markSeen('$2'), true)
  assert.equal(dedupe.markSeen('$3'), true)
  assert.equal(dedupe.markSeen('$4'), true) // evicts $1
  assert.equal(dedupe.hasSeen('$1'), false)
  assert.equal(dedupe.hasSeen('$4'), true)
})

test('computeRoomUnreadCount respects read receipts, excludes own/edited/redacted events, and caps badge at 99+', () => {
  const events = [
    fakeEvent({ id: '$1', sender: ALEX, content: { msgtype: 'm.text', body: 'old' } }),
    fakeEvent({ id: '$2', sender: ME, content: { msgtype: 'm.text', body: 'my reply' } }),
    fakeEvent({ id: '$3', sender: ALEX, content: { msgtype: 'm.text', body: 'new 1' } }),
    fakeEvent({ id: '$4', sender: ALEX, content: { msgtype: 'm.text', body: '* edit', 'm.relates_to': { rel_type: 'm.replace', event_id: '$3' } } }),
    fakeEvent({ id: '$5', sender: ALEX, content: { msgtype: 'm.text', body: 'deleted' }, redacted: true }),
    fakeEvent({ id: '$6', sender: ALEX, content: { msgtype: 'm.text', body: 'new 2' } }),
  ]
  const room = createFakeRoom('!r1:example.test', events, '$1')
  assert.equal(computeRoomUnreadCount(room, ME, false), 2)
  assert.equal(computeRoomUnreadCount(room, ME, true), 0)
  assert.equal(formatUnreadBadge(0), '')
  assert.equal(formatUnreadBadge(5), '5')
  assert.equal(formatUnreadBadge(120), '99+')
})

test('notification preferences and mute state are isolated per account and default desktop previews and opt-in OS/push to false', () => {
  const storage = createFakeStorage()
  const defaults = loadNotificationPreferences(ALEX, storage)
  assert.equal(defaults.inAppEnabled, false)
  assert.equal(defaults.desktopEnabled, false)
  assert.equal(defaults.backgroundPushEnabled, false)
  assert.equal(defaults.showMessagePreview, false)

  const mutedPrefs = toggleRoomMuted(defaults, '!room1:example.test')
  saveNotificationPreferences(ALEX, mutedPrefs, storage)
  assert.equal(isRoomMuted(loadNotificationPreferences(ALEX, storage), '!room1:example.test'), true)
  assert.equal(isRoomMuted(loadNotificationPreferences(SAM, storage), '!room1:example.test'), false)
})

test('MatrixTabCoordinator broadcasts unread counts and activity notifications from leader to standby without self-echo', () => {
  const channels = new Map()
  const createChannel = (name) => {
    if (!channels.has(name)) channels.set(name, new Set())
    const peers = channels.get(name)
    const ch = {
      onmessage: null,
      postMessage: (data) => {
        for (const p of peers) {
          if (p !== ch) p.onmessage?.({ data })
        }
      },
      close: () => { peers.delete(ch) },
    }
    peers.add(ch)
    return ch
  }

  let standbyUnread = null
  let standbyNotice = null
  let leaderNotice = null

  const leader = new MatrixTabCoordinator(
    { homeserver: 'https://hs.test', userId: ME, deviceId: 'DEV1' },
    { onActivityNotification: (n) => { leaderNotice = n } },
    { createChannel, localStorage: createFakeStorage(), tabId: 'tab-1', locks: null },
  )
  const standby = new MatrixTabCoordinator(
    { homeserver: 'https://hs.test', userId: ME, deviceId: 'DEV1' },
    {
      onUnreadSynced: (u) => { standbyUnread = u },
      onActivityNotification: (n) => { standbyNotice = n },
    },
    { createChannel, localStorage: createFakeStorage(), tabId: 'tab-2', locks: null },
  )

  leader.broadcastUnreadCounts({ '!r1:test': 3 })
  leader.broadcastActivityNotification({ eventId: '$e1', roomId: '!r1:test', title: 'Alex', body: 'Alex: hi', kind: 'message' })

  assert.deepEqual(standbyUnread, { '!r1:test': 3 })
  assert.equal(standbyNotice?.eventId, '$e1')
  assert.equal(leaderNotice, null)

  leader.dispose()
  standby.dispose()
})

test('isEmojiOnlyText handles single, multiple, whitespace, skin-tone, ZWJ, flag, and keycap emojis without misclassifying text or numbers', () => {
  // Valid emoji-only inputs
  assert.equal(isEmojiOnlyText('😀'), true)
  assert.equal(isEmojiOnlyText('😍'), true)
  assert.equal(isEmojiOnlyText('😍😍'), true)
  assert.equal(isEmojiOnlyText('🥺'), true)
  assert.equal(isEmojiOnlyText('❤️'), true)
  assert.equal(isEmojiOnlyText('  😍😍  '), true)
  assert.equal(isEmojiOnlyText('😍 😍'), true)
  assert.equal(isEmojiOnlyText('👍🏽'), true)
  assert.equal(isEmojiOnlyText('👨‍💻'), true)
  assert.equal(isEmojiOnlyText('👨‍👩‍👧‍👦'), true)
  assert.equal(isEmojiOnlyText('👩‍💻🎉'), true)
  assert.equal(isEmojiOnlyText('🇮🇳'), true)
  assert.equal(isEmojiOnlyText('🇺🇸🇮🇳'), true)
  assert.equal(isEmojiOnlyText('1️⃣'), true)
  assert.equal(isEmojiOnlyText('#️⃣*️⃣'), true)

  // Must NOT classify as emoji-only
  assert.equal(isEmojiOnlyText(''), false)
  assert.equal(isEmojiOnlyText('   '), false)
  assert.equal(isEmojiOnlyText('Hello'), false)
  assert.equal(isEmojiOnlyText('Hello 😍'), false)
  assert.equal(isEmojiOnlyText('I love ❤️'), false)
  assert.equal(isEmojiOnlyText('123'), false)
  assert.equal(isEmojiOnlyText('1'), false)
  assert.equal(isEmojiOnlyText('#'), false)
  assert.equal(isEmojiOnlyText('*'), false)
  assert.equal(isEmojiOnlyText('!?.'), false)
  assert.equal(isEmojiOnlyText('😍!'), false)
})

test('ChatMessageRow and responsive CSS render emoji-only messages via dedicated non-bubble path', () => {
  const appSrc = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const cssSrc = fs.readFileSync(new URL('../src/responsive.css', import.meta.url), 'utf8')
  assert.match(appSrc, /emoji-only-message/)
  assert.match(appSrc, /emoji-only-content/)
  assert.match(appSrc, /emoji-only-glyphs/)
  assert.match(appSrc, /isEmojiOnlyText\(message\.body\)/)
  assert.match(cssSrc, /\.emoji-only-content[\s\S]*background:\s*transparent/)
  assert.match(cssSrc, /\.emoji-only-glyphs[\s\S]*font-size:\s*64px/)
  assert.match(cssSrc, /\.emoji-only-glyphs[\s\S]*line-height:\s*1\.2/)
  assert.match(cssSrc, /\.emoji-only-glyphs\s*\{\s*font-size:\s*52px/)
})

test('NotificationDeduplicator persists across reloads, prunes by TTL, isolates accounts, and supports seedSeen/clear', () => {
  const storage = createFakeStorage()
  let now = 1_000_000
  const keyA = notificationDedupeStorageKey(ALEX)
  const keyB = notificationDedupeStorageKey(SAM)

  const session1 = new NotificationDeduplicator({
    maxEntries: 4,
    ttlMs: 10_000,
    storageKey: keyA,
    storage,
    now: () => now,
  })
  assert.equal(session1.markSeen('$old1'), true)
  assert.equal(session1.markSeen('$old1'), false)
  session1.seedSeen(['$hist1', '$hist2'])

  // Simulate full page reload with same storage
  const session2 = new NotificationDeduplicator({
    maxEntries: 4,
    ttlMs: 10_000,
    storageKey: keyA,
    storage,
    now: () => now,
  })
  assert.equal(session2.hasSeen('$old1'), true)
  assert.equal(session2.hasSeen('$hist1'), true)
  assert.equal(session2.markSeen('$hist2'), false)

  // Account isolation
  const otherAccount = new NotificationDeduplicator({
    maxEntries: 4,
    ttlMs: 10_000,
    storageKey: keyB,
    storage,
    now: () => now,
  })
  assert.equal(otherAccount.hasSeen('$old1'), false)

  // TTL expiry allows re-notification only after retention window
  now += 10_001
  assert.equal(session2.hasSeen('$old1'), false)
  assert.equal(session2.markSeen('$old1'), true)

  // Clear wipes persisted state on logout
  session2.clear()
  const session3 = new NotificationDeduplicator({
    maxEntries: 4,
    ttlMs: 10_000,
    storageKey: keyA,
    storage,
    now: () => now,
  })
  assert.equal(session3.hasSeen('$old1'), false)
})

test('isEventAlreadyRead and shouldNotifyForTimelineEvent prevent historical, backfilled, and read replays', () => {
  const events = [
    fakeEvent({ id: '$1', sender: ALEX, content: { msgtype: 'm.text', body: 'first' } }),
    fakeEvent({ id: '$2', sender: ALEX, content: { msgtype: 'm.text', body: 'second (read up to here)' } }),
    fakeEvent({ id: '$3', sender: ALEX, content: { msgtype: 'm.text', body: 'third (unread)' } }),
  ]
  const room = createFakeRoom('!r1:example.test', events, '$2')

  assert.equal(isEventAlreadyRead(room, ME, '$1'), true)
  assert.equal(isEventAlreadyRead(room, ME, '$2'), true)
  assert.equal(isEventAlreadyRead(room, ME, '$3'), false)
  assert.equal(isEventAlreadyRead(room, ME, '$unknown'), false)

  // Genuinely new unread event notifies
  assert.equal(shouldNotifyForTimelineEvent({
    initialSyncDone: true,
    isLeader: true,
    toStartOfTimeline: false,
    removed: false,
    liveEvent: true,
    isHistoricalEvent: false,
    alreadyRead: false,
  }), true)

  // Suppressed cases
  assert.equal(shouldNotifyForTimelineEvent({ initialSyncDone: false, isLeader: true }), false)
  assert.equal(shouldNotifyForTimelineEvent({ initialSyncDone: true, isLeader: false }), false)
  assert.equal(shouldNotifyForTimelineEvent({ initialSyncDone: true, isLeader: true, toStartOfTimeline: true }), false)
  assert.equal(shouldNotifyForTimelineEvent({ initialSyncDone: true, isLeader: true, removed: true }), false)
  assert.equal(shouldNotifyForTimelineEvent({ initialSyncDone: true, isLeader: true, liveEvent: false }), false)
  assert.equal(shouldNotifyForTimelineEvent({ initialSyncDone: true, isLeader: true, isHistoricalEvent: true }), false)
  assert.equal(shouldNotifyForTimelineEvent({ initialSyncDone: true, isLeader: true, alreadyRead: true }), false)
})

test('App.tsx, sw.js, and matrixVerification.ts enforce persistent dedupe, live-only notifications, and terminal verifier cleanup', () => {
  const appSrc = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const swSrc = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
  const verSrc = fs.readFileSync(new URL('../src/matrixVerification.ts', import.meta.url), 'utf8')

  // App.tsx notification guards
  assert.match(appSrc, /notificationDedupeStorageKey\(/)
  assert.match(appSrc, /historicalEventIdsRef/)
  assert.match(appSrc, /shouldNotifyForTimelineEvent\(/)
  assert.match(appSrc, /isEventAlreadyRead\(/)
  assert.match(appSrc, /broadcastActivityNotification\(/)
  assert.match(appSrc, /toStartOfTimeline\?: boolean/)

  // Service worker persists seen event IDs in Cache API
  assert.match(swSrc, /SW_SEEN_EVENTS_URL/)
  assert.match(swSrc, /persistSeenEventIds/)
  assert.match(swSrc, /loadSeenEventIds/)

  // Verification lifecycle guards
  assert.match(verSrc, /detachVerifier\(flow\)/)
  assert.match(verSrc, /!existingTerminal && incomingTerminal/)
  assert.match(verSrc, /elapsedSinceRequestMs/)
})
