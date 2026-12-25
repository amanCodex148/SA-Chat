import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { computePopoverPosition } from '../src/emojiPickerPosition.ts'
import {
  acceptMatrixInvitation,
  deleteMatrixInvitation,
  derivePendingInvitations,
  hasRoomConversationHistory,
  isEmptyRoomEligibleForRemoval,
  rejectMatrixInvitation,
  removeEmptyMatrixRoom,
} from '../src/matrixInvitations.ts'

test('computePopoverPosition places composer picker above trigger when space exists', () => {
  const pos = computePopoverPosition({
    anchorRect: { left: 290, top: 720, right: 326, bottom: 756, width: 36, height: 36 },
    panelWidth: 316,
    panelHeight: 356,
    viewportWidth: 1280,
    viewportHeight: 800,
    preferredSide: 'top',
    align: 'start',
    margin: 12,
  })
  assert.equal(pos.placement, 'top')
  assert.equal(pos.left, 290)
  assert.equal(pos.top, 720 - 8 - 356)
})

test('computePopoverPosition flips reaction picker to bottom when near top edge and clamps inside narrow viewport', () => {
  const pos = computePopoverPosition({
    anchorRect: { left: 320, top: 64, right: 350, bottom: 88, width: 30, height: 24 },
    panelWidth: 316,
    panelHeight: 356,
    viewportWidth: 375,
    viewportHeight: 667,
    preferredSide: 'top',
    align: 'end',
    margin: 12,
  })
  assert.equal(pos.placement, 'bottom')
  assert.ok(pos.left >= 12 && pos.left <= 375 - 316 - 12)
  assert.ok(pos.top >= 12 && pos.top <= 667 - 356 - 12)
})

test('derivePendingInvitations excludes joined rooms, deduplicates roomIds, and extracts sender metadata', () => {
  const mkRoom = (roomId, membership, name, senderUserId, senderName, encrypted = true) => ({
    roomId,
    name,
    getMyMembership: () => membership,
    hasEncryptionStateEvent: () => encrypted,
    getLastActiveTimestamp: () => 1700000000000,
    getMember: (uid) => (uid === '@bob:localhost'
      ? { userId: '@bob:localhost', events: { member: { getSender: () => senderUserId, getTs: () => 1700000001000 } } }
      : { userId: senderUserId, name: senderName, membership: 'join' }),
    getMembers: () => [
      { userId: senderUserId, name: senderName, membership: 'join' },
      { userId: '@bob:localhost', name: 'Bob', membership },
    ],
  })

  const rooms = [
    mkRoom('!joined:localhost', 'join', 'Joined Chat', '@carol:localhost', 'Carol'),
    mkRoom('!inv1:localhost', 'invite', 'Empty Room', '@alice:localhost', 'Alice'),
    mkRoom('!inv1:localhost', 'invite', 'Empty Room', '@alice:localhost', 'Alice'),
    mkRoom('!inv2:localhost', 'invite', 'Project Room', '@dave:localhost', 'Dave', false),
  ]

  const pending = derivePendingInvitations(rooms, '@bob:localhost')
  assert.equal(pending.length, 2)
  assert.deepEqual(pending.map((p) => p.roomId), ['!inv1:localhost', '!inv2:localhost'])
  assert.equal(pending[0].senderUserId, '@alice:localhost')
  assert.equal(pending[0].senderName, 'Alice')
  assert.equal(pending[0].roomName, null)
  assert.equal(pending[0].isEncrypted, true)
  assert.equal(pending[1].roomName, 'Project Room')
  assert.equal(pending[1].isEncrypted, false)
})

test('accept, reject, and delete enforce server-side Matrix operations without hiding active invites on failure', async () => {
  const calls = []
  const room = { roomId: '!inv1:localhost', getMyMembership: () => 'invite' }

  const clientOk = {
    async joinRoom(id) { calls.push(['join', id]); return room },
    async leave(id) { calls.push(['leave', id]); return {} },
    async forget(id) { calls.push(['forget', id]); return {} },
  }

  await acceptMatrixInvitation(clientOk, room)
  await rejectMatrixInvitation(clientOk, room)
  await deleteMatrixInvitation(clientOk, room, room.roomId)

  assert.deepEqual(calls, [
    ['join', '!inv1:localhost'],
    ['leave', '!inv1:localhost'],
    ['leave', '!inv1:localhost'],
    ['forget', '!inv1:localhost'],
  ])

  const failCalls = []
  const clientFailLeave = {
    async joinRoom() { throw new Error('join failed') },
    async leave() { failCalls.push('leave'); throw new Error('leave failed') },
    async forget() { failCalls.push('forget'); return {} },
  }

  await assert.rejects(() => acceptMatrixInvitation(clientFailLeave, room), /join failed/)
  await assert.rejects(() => rejectMatrixInvitation(clientFailLeave, room), /leave failed/)
  await assert.rejects(() => deleteMatrixInvitation(clientFailLeave, room, room.roomId), /leave failed/)
  assert.deepEqual(failCalls, ['leave', 'leave'])
})

test('composer CSS keeps 8-10px parent grid column-gap between attach, emoji, schedule, and send on desktop and mobile', () => {
  const css = fs.readFileSync(path.resolve('src/responsive.css'), 'utf8')
  assert.match(css, /\.matrix-composer \{[^}]*column-gap: 9px;/)
  assert.match(css, /column-gap: 8px; row-gap: 3px;/)
  assert.match(css, /\.matrix-composer > \.emoji-compose-toggle \{[^}]*width: 36px; height: 36px;/)
})

test('upstream GlassLayer is wired as first child of [data-glass-host] with CSS fallback when WebGL2 is unavailable', () => {
  const pickerSrc = fs.readFileSync(path.resolve('src/components/AnchoredEmojiPicker.tsx'), 'utf8')
  const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  const css = fs.readFileSync(path.resolve('src/responsive.css'), 'utf8')
  const glassLayerSrc = fs.readFileSync(path.resolve('src/components/liquid-glass/glass-layer.tsx'), 'utf8')

  assert.match(pickerSrc, /data-glass-host=""[\s\S]*?anchored-emoji-popover[\s\S]*?<GlassLayer[\s\S]*?material="clear"[\s\S]*?except="\.anchored-emoji-popover"/)
  assert.match(appSrc, /<button ref=\{emojiToggleRef\} data-glass-host=""[\s\S]*?className="tool-btn emoji-compose-toggle"[\s\S]*?><GlassLayer material="clear"/)
  assert.match(css, /\.matrix-composer > \.emoji-compose-toggle \{[^}]*backdrop-filter:\s*blur\(12px\)\s*saturate\(140%\)/)
  assert.match(css, /\.anchored-emoji-popover \{[^}]*backdrop-filter:\s*blur\(16px\)\s*saturate\(150%\)/)
  assert.match(glassLayerSrc, /\[data-glass-host\]\[data-glass-ready\]\{background:transparent!important/)
  assert.match(glassLayerSrc, /delete host\.dataset\.glassReady/)
})

test('emoji picker disables preview, hides category headings, uses 21px graphic inside 35px target, and shifts upward with ResizeObserver', () => {
  const css = fs.readFileSync(path.resolve('src/responsive.css'), 'utf8')
  const pickerSrc = fs.readFileSync(path.resolve('src/components/AnchoredEmojiPicker.tsx'), 'utf8')
  assert.match(css, /\.sa-chat-emoji-picker \{[^}]*--epr-emoji-size: 21px;/)
  assert.match(css, /\.sa-chat-emoji-picker \{[^}]*--epr-emoji-padding: 7px;/)
  assert.match(css, /\.sa-chat-emoji-picker \{[^}]*--epr-category-label-height: 0px;/)
  assert.match(css, /\.sa-chat-emoji-picker \.epr-emoji-category-label \{ display: none;/)
  assert.match(css, /\.sa-chat-emoji-picker \.epr-emoji:focus-visible \{[^}]*outline: 2px solid #f5c451;/)
  assert.match(css, /\.sa-chat-emoji-picker \.epr-emoji:active \{/)
  assert.doesNotMatch(css, /\.sa-chat-emoji-picker \.epr-emoji[^}]*transform:\s*scale/)
  assert.match(pickerSrc, /previewConfig=\{\{ showPreview: false \}\}/)
  assert.match(pickerSrc, /ResizeObserver/)
  assert.match(pickerSrc, /shiftUp: 10/)

  const shifted = computePopoverPosition({
    anchorRect: { left: 290, top: 720, right: 326, bottom: 756, width: 36, height: 36 },
    panelWidth: 316,
    panelHeight: 324,
    viewportWidth: 1280,
    viewportHeight: 800,
    preferredSide: 'top',
    align: 'start',
    offset: 8,
    shiftUp: 10,
    margin: 12,
  })
  assert.equal(shifted.placement, 'top')
  assert.equal(shifted.top, 720 - 8 - 10 - 324)
  assert.ok(shifted.top >= 12 && shifted.top + 324 <= 800 - 12)
})

function makeFakeRoom({
  roomId = '!empty:localhost',
  membership = 'join',
  myUserId = '@alice:localhost',
  events = [],
  pending = [],
} = {}) {
  return {
    roomId,
    myUserId,
    getMyMembership: () => membership,
    getLiveTimeline: () => ({ getEvents: () => events }),
    getPendingEvents: () => pending,
  }
}

function makeFakeEvent({ type, wireType = type, state = false, redacted = false, status = null } = {}) {
  return {
    getType: () => type,
    getWireType: () => wireType,
    isState: () => state,
    isRedacted: () => redacted,
    status,
  }
}

test('empty-room eligibility ignores state events and protects decrypted, encrypted, media, and pending messages', () => {
  const stateOnlyRoom = makeFakeRoom({
    events: [
      makeFakeEvent({ type: 'm.room.create', state: true }),
      makeFakeEvent({ type: 'm.room.member', state: true }),
      makeFakeEvent({ type: 'm.room.encryption', state: true }),
      makeFakeEvent({ type: 'm.room.message', state: false, redacted: true }),
      makeFakeEvent({ type: 'm.room.message', state: false, status: 'cancelled' }),
    ],
    pending: [
      makeFakeEvent({ type: 'm.room.message', status: 'cancelled' }),
    ],
  })
  assert.equal(hasRoomConversationHistory(stateOnlyRoom), false)
  assert.equal(isEmptyRoomEligibleForRemoval(stateOnlyRoom, '@alice:localhost'), true)
  assert.equal(isEmptyRoomEligibleForRemoval(stateOnlyRoom, '@bob:localhost'), false)

  const decryptedRoom = makeFakeRoom({
    events: [
      makeFakeEvent({ type: 'm.room.create', state: true }),
      makeFakeEvent({ type: 'm.room.message', wireType: 'm.room.encrypted', state: false }),
    ],
  })
  assert.equal(hasRoomConversationHistory(decryptedRoom), true)
  assert.equal(isEmptyRoomEligibleForRemoval(decryptedRoom, '@alice:localhost'), false)

  const undecryptedMediaRoom = makeFakeRoom({
    events: [
      makeFakeEvent({ type: 'm.room.encrypted', wireType: 'm.room.encrypted', state: false }),
    ],
  })
  assert.equal(hasRoomConversationHistory(undecryptedMediaRoom), true)
  assert.equal(isEmptyRoomEligibleForRemoval(undecryptedMediaRoom, '@alice:localhost'), false)

  const pendingRoom = makeFakeRoom({
    pending: [makeFakeEvent({ type: 'm.room.message', status: 'not_sent' })],
  })
  assert.equal(isEmptyRoomEligibleForRemoval(pendingRoom, '@alice:localhost'), false)
  assert.equal(isEmptyRoomEligibleForRemoval(makeFakeRoom({ membership: 'invite' }), '@alice:localhost'), false)
})

test('removeEmptyMatrixRoom leaves joined rooms then forgets, skips leave for left rooms, and deduplicates double-clicks', async () => {
  const calls = []
  let resolveLeave
  const joinedRoom = makeFakeRoom({ roomId: '!joined:localhost', membership: 'join' })
  const client = {
    getUserId: () => '@alice:localhost',
    getRoom: (id) => (id === '!joined:localhost' ? joinedRoom : null),
    leave: (id) => {
      calls.push(['leave', id])
      return new Promise((resolve) => { resolveLeave = resolve })
    },
    forget: async (id) => {
      calls.push(['forget', id])
    },
  }

  const p1 = removeEmptyMatrixRoom(client, joinedRoom, '!joined:localhost', '@alice:localhost')
  const p2 = removeEmptyMatrixRoom(client, joinedRoom, '!joined:localhost', '@alice:localhost')
  resolveLeave()
  await Promise.all([p1, p2])
  assert.deepEqual(calls, [
    ['leave', '!joined:localhost'],
    ['forget', '!joined:localhost'],
  ])

  const leftCalls = []
  const leftRoom = makeFakeRoom({ roomId: '!left:localhost', membership: 'leave' })
  const leftClient = {
    getUserId: () => '@alice:localhost',
    getRoom: () => leftRoom,
    leave: async (id) => { leftCalls.push(['leave', id]) },
    forget: async (id) => { leftCalls.push(['forget', id]) },
  }
  await removeEmptyMatrixRoom(leftClient, leftRoom, '!left:localhost', '@alice:localhost')
  assert.deepEqual(leftCalls, [['forget', '!left:localhost']])
})

test('removeEmptyMatrixRoom preserves state on leave/forget failure, allows retry, and isolates accounts', async () => {
  const emptyRoom = makeFakeRoom({ roomId: '!fail:localhost', membership: 'join' })
  const calls = []
  let shouldFailLeave = true
  let shouldFailForget = true

  const client = {
    getUserId: () => '@alice:localhost',
    getRoom: () => emptyRoom,
    leave: async (id) => {
      calls.push(['leave', id])
      if (shouldFailLeave) throw new Error('leave failed')
    },
    forget: async (id) => {
      calls.push(['forget', id])
      if (shouldFailForget) throw new Error('forget failed')
    },
  }

  await assert.rejects(() => removeEmptyMatrixRoom(client, emptyRoom, '!fail:localhost', '@alice:localhost'), /leave failed/)
  assert.deepEqual(calls, [['leave', '!fail:localhost']])

  shouldFailLeave = false
  await assert.rejects(() => removeEmptyMatrixRoom(client, emptyRoom, '!fail:localhost', '@alice:localhost'), /forget failed/)
  assert.deepEqual(calls, [
    ['leave', '!fail:localhost'],
    ['leave', '!fail:localhost'],
    ['forget', '!fail:localhost'],
  ])

  shouldFailForget = false
  await removeEmptyMatrixRoom(client, emptyRoom, '!fail:localhost', '@alice:localhost')
  assert.equal(calls.filter(([op]) => op === 'forget').length, 2)

  await assert.rejects(
    () => removeEmptyMatrixRoom(client, emptyRoom, '!fail:localhost', '@bob:localhost'),
    /active Matrix account/,
  )

  const messageRoom = makeFakeRoom({
    roomId: '!msg:localhost',
    membership: 'join',
    events: [makeFakeEvent({ type: 'm.room.message' })],
  })
  await assert.rejects(
    () => removeEmptyMatrixRoom(client, messageRoom, '!msg:localhost', '@alice:localhost'),
    /message history/,
  )
})

test('composer emoji trigger is hidden on phone/tablet and search shortcut keycap is removed everywhere', () => {
  const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  const css = fs.readFileSync(path.resolve('src/responsive.css'), 'utf8')

  // Search box shortcut button (<kbd>⌘ K</kbd>) removed on all devices, search input intact
  assert.ok(appSrc.includes('<label className="search-box"><Search size={15}/><input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Search conversations"/></label>'))
  assert.doesNotMatch(appSrc, /<kbd>⌘ K<\/kbd>/)

  // Desktop emoji picker button still rendered and wired in JSX
  assert.match(appSrc, /className="tool-btn emoji-compose-toggle"/)

  // Phone/tablet media query hides emoji button and collapses grid to 4 columns with no gap
  assert.match(css, /@media \(max-width: 1024px\), \(hover: none\) and \(pointer: coarse\) \{[\s\S]*?grid-template-columns: 34px minmax\(0, 1fr\) 34px 40px;[\s\S]*?"attach input schedule send"[\s\S]*?\.matrix-composer > \.emoji-compose-toggle \{\s*display: none;/)

  // Narrow mobile rule (<= 760px) stays aligned on 4 columns and does not re-enable emoji slot
  assert.match(css, /@media \(max-width: 760px\) \{[\s\S]*?\.matrix-composer \{ min-height: 54px; grid-template-columns: 34px minmax\(0, 1fr\) 34px 40px; grid-template-areas: "attach input schedule send" "hint hint hint hint";/)
})
