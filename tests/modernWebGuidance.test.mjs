import test from 'node:test'
import assert from 'node:assert/strict'
import { handleComposerKeyDown } from '../src/composerInput.ts'
import { MatrixTabCoordinator } from '../src/tabCoordinator.ts'

function createKeyDownEvent(overrides = {}) {
  let prevented = 0
  let submitted = 0
  const event = {
    key: 'Enter',
    shiftKey: false,
    isComposing: false,
    keyCode: 13,
    nativeEvent: {
      isComposing: false,
      keyCode: 13,
    },
    preventDefault() {
      prevented += 1
    },
    currentTarget: {
      form: {
        requestSubmit() {
          submitted += 1
        },
      },
    },
    ...overrides,
  }
  return {
    event,
    get prevented() {
      return prevented
    },
    get submitted() {
      return submitted
    },
  }
}

test('IME-safe Enter ignores composing Enter and keyCode 229', () => {
  const topLevelComposing = createKeyDownEvent({ isComposing: true })
  assert.equal(handleComposerKeyDown(topLevelComposing.event, true), false)
  assert.equal(topLevelComposing.prevented, 0)
  assert.equal(topLevelComposing.submitted, 0)

  const reactNativeComposing = createKeyDownEvent({
    isComposing: undefined,
    nativeEvent: { isComposing: true, keyCode: 13 },
  })
  assert.equal(handleComposerKeyDown(reactNativeComposing.event, true), false)
  assert.equal(reactNativeComposing.prevented, 0)
  assert.equal(reactNativeComposing.submitted, 0)

  const safari229 = createKeyDownEvent({
    isComposing: false,
    keyCode: 229,
    nativeEvent: { isComposing: false, keyCode: 229 },
  })
  assert.equal(handleComposerKeyDown(safari229.event, true), false)
  assert.equal(safari229.prevented, 0)
  assert.equal(safari229.submitted, 0)
})

test('Normal Enter submits while Shift+Enter and sendOnEnter=false preserve newline/default', () => {
  const normalEnter = createKeyDownEvent()
  assert.equal(handleComposerKeyDown(normalEnter.event, true), true)
  assert.equal(normalEnter.prevented, 1)
  assert.equal(normalEnter.submitted, 1)

  const shiftEnter = createKeyDownEvent({ shiftKey: true })
  assert.equal(handleComposerKeyDown(shiftEnter.event, true), false)
  assert.equal(shiftEnter.prevented, 0)
  assert.equal(shiftEnter.submitted, 0)

  const enterDisabled = createKeyDownEvent()
  assert.equal(handleComposerKeyDown(enterDisabled.event, false), false)
  assert.equal(enterDisabled.prevented, 0)
  assert.equal(enterDisabled.submitted, 0)
})

test('Copying array methods preserve source arrays while maintaining order', () => {
  const events = [
    { id: '1', sender: '@other:example.org', ts: 10 },
    { id: '2', sender: '@me:example.org', ts: 20 },
    { id: '3', sender: '@other:example.org', ts: 30 },
  ]
  const latestOther = events.toReversed().find((ev) => ev.sender !== '@me:example.org')
  assert.equal(latestOther?.id, '3')
  assert.deepEqual(events.map((ev) => ev.id), ['1', '2', '3'])

  const outbox = [
    { id: 'b', createdAt: 200 },
    { id: 'a', createdAt: 100 },
    { id: 'c', createdAt: 300 },
  ]
  const sorted = outbox.toSorted((left, right) => left.createdAt - right.createdAt)
  assert.deepEqual(sorted.map((item) => item.id), ['a', 'b', 'c'])
  assert.deepEqual(outbox.map((item) => item.id), ['b', 'a', 'c'])
})

test('MatrixTabCoordinator Promise.withResolvers() lock handoff and dispose', async () => {
  const held = new Map()
  const waiters = new Map()
  const locks = {
    async request(name, options, callback) {
      if (options.ifAvailable) {
        if (held.has(name)) {
          return await callback(null)
        }
        held.set(name, true)
        try {
          return await callback({ name })
        } finally {
          held.delete(name)
          const next = waiters.get(name)?.shift()
          if (next) next()
        }
      }

      if (held.has(name)) {
        await new Promise((resolve) => {
          const list = waiters.get(name) ?? []
          list.push(resolve)
          waiters.set(name, list)
        })
      }
      held.set(name, true)
      try {
        return await callback({ name })
      } finally {
        held.delete(name)
        const next = waiters.get(name)?.shift()
        if (next) next()
      }
    },
  }

  const rolesA = []
  const rolesB = []
  const session = {
    homeserver: 'https://matrix.example.org',
    userId: '@alice:example.org',
    deviceId: 'DEV1',
  }

  const tabA = new MatrixTabCoordinator(
    session,
    { onRoleChange: (role) => rolesA.push(role) },
    { locks, createChannel: null, localStorage: null, tabId: 'tab-a' },
  )
  const tabB = new MatrixTabCoordinator(
    session,
    { onRoleChange: (role) => rolesB.push(role) },
    { locks, createChannel: null, localStorage: null, tabId: 'tab-b' },
  )

  assert.equal(await tabA.start(), 'leader')
  assert.equal(await tabB.start(), 'standby')
  assert.deepEqual(rolesA, ['leader'])
  assert.deepEqual(rolesB, ['standby'])

  tabA.release()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(tabB.currentRole, 'leader')
  assert.deepEqual(rolesB, ['standby', 'leader'])

  tabB.dispose()
  tabA.dispose()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(held.size, 0)
})
