import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

const appSource = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')

test('App initializes with empty active conversation and does not auto-select first room on refreshRooms', () => {
  assert.match(appSource, /const \[activeId, setActiveId\] = useState\(''\)/)
  assert.match(appSource, /const activeRoomRef = useRef\(''\)/)

  const refreshRoomsMatch = /const refreshRooms = useCallback\(\(matrix: sdk\.MatrixClient\) => \{[\s\S]*?\}, \[\]\)/.exec(appSource)
  assert.ok(refreshRoomsMatch, 'refreshRooms callback must exist in src/App.tsx')
  const refreshRoomsBody = refreshRoomsMatch[0]

  assert.match(refreshRoomsBody, /setRooms\(next\.sort/)
  assert.equal(
    /setActiveId\(|activeRoomRef\.current\s*=/.test(refreshRoomsBody),
    false,
    'refreshRooms must not auto-select a conversation during initialization or background sync',
  )
})

test('App does not persist or restore active conversation selection in browser storage', () => {
  assert.equal(
    /(localStorage|sessionStorage)\.(getItem|setItem)\([^)]*(activeId|activeRoom|lastRoom|selectedRoom)/i.test(appSource),
    false,
    'active conversation selection must not be stored in or restored from localStorage/sessionStorage',
  )
})

test('App renders default empty-state landing screen when no conversation is selected and clears selection on back', () => {
  assert.match(appSource, /<h2>No conversations yet<\/h2>/)
  assert.match(appSource, /<Plus size=\{15\}\/> Find a person/)
  assert.match(
    appSource,
    /aria-label="Back to chats"[\s\S]*?activeRoomRef\.current = ''[\s\S]*?setActiveId\(''\)/,
    'Back to chats button must clear active conversation selection',
  )
  assert.match(
    appSource,
    /\(syncStatus === 'offline' \|\| Boolean\(syncError\)\)/,
    'Default landing screen must render immediately during initial sync without flashing offline error',
  )
})
