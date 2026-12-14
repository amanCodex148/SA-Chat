import test from 'node:test'
import assert from 'node:assert/strict'
import { roomTitle } from '../src/matrixChat.ts'

test('roomTitle resolves peer display name/userId even when room.name was set to current user', () => {
  const room = {
    name: 's54_bob_9fdd9c',
    getMembers() {
      return [
        { userId: '@s54_alice_9fdd9c:localhost', name: 'Alice', membership: 'join' },
        { userId: '@s54_bob_9fdd9c:localhost', name: 's54_bob_9fdd9c', membership: 'join' },
      ]
    },
    getJoinedMembers() {
      return this.getMembers()
    },
  }

  assert.equal(roomTitle(room, '@s54_bob_9fdd9c:localhost'), 'Alice')
  assert.equal(roomTitle(room, '@s54_alice_9fdd9c:localhost'), 's54_bob_9fdd9c')
})

test('roomTitle resolves invited peer before invite is accepted', () => {
  const room = {
    name: 'Empty Room',
    getMembers() {
      return [
        { userId: '@alice:localhost', name: 'Alice', membership: 'join' },
        { userId: '@bob:localhost', name: '@bob:localhost', membership: 'invite' },
      ]
    },
    getJoinedMembers() {
      return [{ userId: '@alice:localhost', name: 'Alice', membership: 'join' }]
    },
  }

  assert.equal(roomTitle(room, '@alice:localhost'), '@bob:localhost')
  assert.equal(roomTitle(room, '@bob:localhost'), 'Alice')
})
