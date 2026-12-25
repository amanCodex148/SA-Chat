import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import * as sdk from 'matrix-js-sdk'
import { EventStatus } from 'matrix-js-sdk/lib/models/event-status.js'
import {
  cancelPendingOrUpload,
  clearLocalSessionState,
  connectMatrix,
  createTransactionId,
  decryptRoomAttachment,
  editEncryptedText,
  hasConfirmedEventForTxn,
  isRetryableSendError,
  MatrixEvents,
  redactOwnMessage,
  resendOrSendPendingMessage,
  roomMessages,
  sanitizeSendErrorMessage,
  sendEncryptedFile,
  sendEncryptedText,
  startMatrixSync,
  toggleMessageReaction,
} from '../src/matrixChat.ts'
import {
  clearPendingOutbox,
  loadPendingOutboxMessages,
  removePendingOutboxMessage,
  savePendingOutboxMessage,
} from '../src/pendingOutbox.ts'
import { sessionCoordinationKey } from '../src/tabCoordinator.ts'

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    _map: map,
  }
}

function setupBrowserEnv() {
  if (!globalThis.crypto) {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
  }
  const sessionMap = createMemoryStorage()
  const localMap = createMemoryStorage()
  globalThis.window = {
    isSecureContext: true,
    location: { origin: 'https://chat.example.test', hostname: 'chat.example.test' },
    crypto: globalThis.crypto,
    btoa: (str) => Buffer.from(str, 'latin1').toString('base64'),
    atob: (str) => Buffer.from(str, 'base64').toString('latin1'),
  }
  globalThis.sessionStorage = sessionMap
  globalThis.localStorage = localMap
  return { sessionMap, localMap }
}

function installFakeOutboxDb() {
  const databases = new Map()
  const getDbTables = (dbName) => {
    let tables = databases.get(dbName)
    if (!tables) {
      tables = { msgMap: new Map(), keyMap: new Map() }
      databases.set(dbName, tables)
    }
    return tables
  }
  const outboxTables = getDbTables('sa-chat-pending-outbox')
  const makeRequest = (fn) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null }
    queueMicrotask(() => {
      try {
        req.result = fn(req)
        req.onsuccess?.()
      } catch (error) {
        req.error = error
        req.onerror?.()
      }
    })
    return req
  }
  const openDb = (dbName) => {
    const { msgMap, keyMap } = getDbTables(dbName)
    return {
      objectStoreNames: { contains: () => true },
      transaction(stores) {
        const pendingOps = []
        const storeApi = (name) => {
          const target = name === 'keys' ? keyMap : msgMap
          const keyProp = name === 'keys' ? 'id' : (dbName === 'sa-chat-pending-outbox' ? 'txnId' : 'id')
          return {
            get: (k) => makeRequest(() => target.get(k)),
            getAll: () => makeRequest(() => [...target.values()]),
            put: (value) => {
              const p = new Promise((resolve) => queueMicrotask(() => { target.set(value[keyProp], value); resolve() }))
              pendingOps.push(p)
              return makeRequest(() => value[keyProp])
            },
            add: (value) => {
              const p = new Promise((resolve, reject) => queueMicrotask(() => {
                if (target.has(value[keyProp])) {
                  reject(new Error('Key already exists'))
                  return
                }
                target.set(value[keyProp], value)
                resolve()
              }))
              pendingOps.push(p)
              return makeRequest(() => value[keyProp])
            },
            delete: (k) => {
              const p = new Promise((resolve) => queueMicrotask(() => { target.delete(k); resolve() }))
              pendingOps.push(p)
              return makeRequest(() => undefined)
            },
            clear: () => {
              const p = new Promise((resolve) => queueMicrotask(() => { target.clear(); resolve() }))
              pendingOps.push(p)
              return makeRequest(() => undefined)
            },
          }
        }
        const tx = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: (name) => storeApi(typeof stores === 'string' ? stores : name),
        }
        setTimeout(() => {
          void Promise.all(pendingOps).then(() => tx.oncomplete?.(), () => tx.onerror?.())
        }, 0)
        return tx
      },
      close() {},
    }
  }
  globalThis.indexedDB = {
    open: (dbName) => makeRequest((req) => {
      const db = openDb(dbName)
      req.result = db
      req.onupgradeneeded?.()
      return db
    }),
  }
  return outboxTables
}

function makeRoom({
  roomId = '!room:example.test',
  myUserId = '@alice:example.test',
  peerId = '@bob:example.test',
  encrypted = true,
  pendingEvents = [],
  timelineEvents = [],
  readUpToEventId = null,
} = {}) {
  const joinedMembers = [{ userId: myUserId }, { userId: peerId }]
  const allEvents = [...timelineEvents]
  return {
    roomId,
    myUserId,
    hasEncryptionStateEvent: () => encrypted,
    getJoinedMembers: () => joinedMembers,
    getLiveTimeline: () => ({ getEvents: () => allEvents }),
    getPendingEvents: () => pendingEvents,
    getEventReadUpTo: (userId) => (userId === peerId ? readUpToEventId : null),
    hasPendingEvent: (eventId) => pendingEvents.some((e) => e.getId() === eventId),
    findEventById: (eventId) => [...allEvents, ...pendingEvents].find((e) => e.getId() === eventId) ?? null,
    getUnfilteredTimelineSet: () => ({
      compareEventOrdering: (leftId, rightId) => {
        const li = allEvents.findIndex((e) => e.getId() === leftId)
        const ri = allEvents.findIndex((e) => e.getId() === rightId)
        if (li === -1 || ri === -1) return null
        return li - ri
      },
    }),
  }
}

function makeEvent({
  id,
  txnId,
  sender = '@alice:example.test',
  type = sdk.EventType.RoomMessage,
  body = 'hello',
  msgtype = 'm.text',
  timestamp = 1_700_000_000_000,
  edited = false,
  redacted = false,
  status = null,
  error = null,
  relatesTo,
  file,
  info,
} = {}) {
  const content = redacted
    ? {}
    : {
        ...(body !== undefined ? { body } : {}),
        ...(type === sdk.EventType.RoomMessage ? { msgtype } : {}),
        ...(relatesTo ? { 'm.relates_to': relatesTo } : {}),
        ...(file ? { file } : {}),
        ...(info ? { info } : {}),
      }
  return {
    status,
    error,
    getId: () => id,
    getTxnId: () => txnId,
    getSender: () => sender,
    getType: () => type,
    getContent: () => content,
    getDate: () => new Date(timestamp),
    getUnsigned: () => (txnId && !id?.startsWith('~') ? { transaction_id: txnId } : {}),
    replacingEventId: () => (edited ? '$edit-1' : undefined),
    isRedacted: () => redacted,
  }
}

test('createTransactionId generates unique UUIDs and all encrypted actions attach transaction IDs', async () => {
  setupBrowserEnv()
  const ids = new Set(Array.from({ length: 50 }, () => createTransactionId()))
  assert.equal(ids.size, 50)
  for (const id of ids) {
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  }

  const captured = []
  const room = makeRoom({
    timelineEvents: [makeEvent({ id: '$orig', sender: '@alice:example.test', body: 'first' })],
  })
  const fakeClient = {
    getUserId: () => '@alice:example.test',
    sendTextMessage: async (roomId, body, txnId) => { captured.push(['text', roomId, body, txnId]); return { event_id: '$1' } },
    sendMessage: async (roomId, content, txnId) => { captured.push(['reply', roomId, content, txnId]); return { event_id: '$2' } },
    sendEvent: async (roomId, type, content, txnId) => { captured.push(['event', roomId, type, content, txnId]); return { event_id: '$3' } },
    redactEvent: async (roomId, eventId, txnId) => { captured.push(['redact', roomId, eventId, txnId]); return { event_id: '$4' } },
  }

  await sendEncryptedText(fakeClient, room, 'hi there')
  await sendEncryptedText(fakeClient, room, 'replying', '$orig')
  await toggleMessageReaction(fakeClient, room, '$orig', '👍')
  await editEncryptedText(fakeClient, room, '$orig', 'edited text')
  await redactOwnMessage(fakeClient, room, '$orig')

  assert.equal(captured.length, 5)
  const usedTxns = captured.map((entry) => entry[entry.length - 1])
  for (const txn of usedTxns) {
    assert.match(txn, /^[0-9a-f-]{36}$/i)
  }
  assert.equal(new Set(usedTxns).size, 5, 'each action gets a distinct transaction ID')

  // Plaintext fallback is blocked in unencrypted rooms
  const plainRoom = makeRoom({ encrypted: false })
  await assert.rejects(sendEncryptedText(fakeClient, plainRoom, 'secret'), /not encrypted/i)
})

test('connectMatrix wires MatrixScheduler and startMatrixSync enables PendingEventOrdering.Detached', async () => {
  setupBrowserEnv()
  let clientOpts = null
  let startOpts = null
  const fakeClient = {
    getUserId: () => '@alice:example.test',
    getDeviceId: () => 'DEV1',
    getAccessToken: () => 'tok',
    whoami: async () => ({ user_id: '@alice:example.test', device_id: 'DEV1' }),
    initRustCrypto: async () => {},
    startClient: async (opts) => { startOpts = opts },
    stopClient: () => {},
  }
  const connected = await connectMatrix(
    {
      userId: '@alice:example.test',
      deviceId: 'DEV1',
      accessToken: 'tok',
      homeserver: 'https://chat.example.test',
    },
    {
      createClientFn: (opts) => {
        clientOpts = opts
        return fakeClient
      },
    },
  )
  assert.ok(clientOpts.scheduler instanceof sdk.MatrixScheduler)
  assert.equal(clientOpts.localTimeoutMs, 60_000)
  await startMatrixSync(connected)
  assert.equal(startOpts.pendingEventOrdering, sdk.PendingEventOrdering.Detached)
  assert.equal(startOpts.initialSyncLimit, 40)
})

test('duplicate submission protection blocks concurrent same-txn sends and skips already-confirmed timeline events', async () => {
  setupBrowserEnv()
  let releaseFirstSend
  let sendCount = 0
  const room = makeRoom()
  const fakeClient = {
    sendTextMessage: async () => {
      sendCount += 1
      return await new Promise((resolve) => {
        releaseFirstSend = () => resolve({ event_id: '$ev-1' })
      })
    },
  }

  const txnId = createTransactionId()
  const firstPromise = sendEncryptedText(fakeClient, room, 'hello', undefined, txnId)
  await assert.rejects(
    sendEncryptedText(fakeClient, room, 'hello', undefined, txnId),
    /already being sent/i,
  )
  releaseFirstSend()
  assert.deepEqual(await firstPromise, { event_id: '$ev-1' })
  assert.equal(sendCount, 1)

  // Once confirmed in live timeline (matching unsigned.transaction_id), resendOrSendPendingMessage must not duplicate
  const confirmedRoom = makeRoom({
    timelineEvents: [makeEvent({ id: '$confirmed', txnId, body: 'hello' })],
  })
  assert.ok(hasConfirmedEventForTxn(confirmedRoom, txnId))
  const skipOutcome = await resendOrSendPendingMessage(fakeClient, confirmedRoom, {
    txnId,
    scopeKey: 's1',
    roomId: confirmedRoom.roomId,
    sender: '@alice:example.test',
    body: 'hello',
    msgtype: 'm.text',
    createdAt: Date.now(),
    status: 'failed',
    retryable: true,
  })
  assert.equal(skipOutcome.alreadyConfirmed, true)
  assert.equal(skipOutcome.event_id, '$confirmed')
  assert.equal(sendCount, 1)
})

test('encrypted outbox persists pending messages securely in IndexedDB, restores across reload, and clears per-scope on logout', async () => {
  setupBrowserEnv()
  const { msgMap } = installFakeOutboxDb()

  const aliceScope = sessionCoordinationKey({
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'DEV_A',
  })
  const bobScope = sessionCoordinationKey({
    homeserver: 'https://chat.example.test',
    userId: '@bob:example.test',
    deviceId: 'DEV_B',
  })

  const txnA = createTransactionId()
  const txnB = createTransactionId()
  await savePendingOutboxMessage({
    txnId: txnA,
    scopeKey: aliceScope,
    roomId: '!r1:example.test',
    sender: '@alice:example.test',
    body: 'Top secret offline payload',
    msgtype: 'm.text',
    createdAt: 200,
    status: 'queued',
    retryable: true,
  })
  await savePendingOutboxMessage({
    txnId: txnB,
    scopeKey: bobScope,
    roomId: '!r2:example.test',
    sender: '@bob:example.test',
    body: 'Other device message',
    msgtype: 'm.text',
    createdAt: 100,
    status: 'failed',
    retryable: true,
  })

  // Plaintext is never written unencrypted to IndexedDB
  const rawStored = JSON.stringify([...msgMap.values()])
  assert.equal(rawStored.includes('Top secret offline payload'), false)
  assert.equal(rawStored.includes('Other device message'), false)

  const aliceRestored = await loadPendingOutboxMessages(aliceScope)
  assert.equal(aliceRestored.length, 1)
  assert.equal(aliceRestored[0].body, 'Top secret offline payload')
  assert.equal(aliceRestored[0].txnId, txnA)

  // Logging out Alice's device clears Alice's outbox while preserving Bob's
  await clearLocalSessionState(
    { stopClient: () => {}, removeAllListeners: () => {}, clearStores: async () => {} },
    { userId: '@alice:example.test', deviceId: 'DEV_A', homeserver: 'https://chat.example.test' },
  )
  assert.deepEqual(await loadPendingOutboxMessages(aliceScope), [])
  const bobAfter = await loadPendingOutboxMessages(bobScope)
  assert.equal(bobAfter.length, 1)
  await removePendingOutboxMessage(txnB)
  await clearPendingOutbox()
})

test('real Matrix SDK Room + LocalEchoUpdated handles resend, cancellation, and avoids duplicate entries on remote echo', async () => {
  setupBrowserEnv()
  const myUserId = '@alice:example.test'
  const roomId = '!e2ee:example.test'
  const room = new sdk.Room(roomId, {
    store: { getPendingEvents: async () => [], setPendingEvents: async () => {} },
    getEventMapper: () => (ev) => new sdk.MatrixEvent(ev),
    decryptEventIfNeeded: async () => {},
    supportsThreads: () => false,
    getUserId: () => myUserId,
  }, myUserId, { pendingEventOrdering: sdk.PendingEventOrdering.Detached })

  // Mark room encrypted
  room.currentState.setStateEvents([
    new sdk.MatrixEvent({
      type: sdk.EventType.RoomEncryption,
      state_key: '',
      sender: myUserId,
      room_id: roomId,
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
      event_id: '$enc',
    }),
  ])

  const localEchoEvents = []
  room.on(MatrixEvents.LocalEchoUpdated, (ev) => {
    localEchoEvents.push({ id: ev.getId(), txnId: ev.getTxnId(), status: ev.status })
  })

  const txnFail = createTransactionId()
  const pendingFail = new sdk.MatrixEvent({
    type: sdk.EventType.RoomMessage,
    sender: myUserId,
    room_id: roomId,
    content: { msgtype: 'm.text', body: 'retry me' },
    event_id: `~${roomId}:${txnFail}`,
    origin_server_ts: Date.now(),
  })
  pendingFail.setTxnId(txnFail)
  pendingFail.setStatus(EventStatus.SENDING)
  room.addPendingEvent(pendingFail, txnFail)
  room.updatePendingEvent(pendingFail, EventStatus.NOT_SENT)

  const txnQueued = createTransactionId()
  const pendingCancel = new sdk.MatrixEvent({
    type: sdk.EventType.RoomMessage,
    sender: myUserId,
    room_id: roomId,
    content: { msgtype: 'm.text', body: 'cancel me' },
    event_id: `~${roomId}:${txnQueued}`,
    origin_server_ts: Date.now() + 10,
  })
  pendingCancel.setTxnId(txnQueued)
  pendingCancel.setStatus(EventStatus.NOT_SENT)
  room.addPendingEvent(pendingCancel, txnQueued)

  let msgs = roomMessages(room)
  assert.equal(msgs.length, 2)
  assert.equal(msgs[0].status, 'failed')
  assert.equal(msgs[1].status, 'failed')

  let resendCalledWith = null
  let cancelledEvent = null
  const client = {
    getRoom: (id) => (id === roomId ? room : null),
    resendEvent: async (ev, r) => {
      resendCalledWith = ev.getTxnId()
      r.updatePendingEvent(ev, EventStatus.SENDING)
      r.updatePendingEvent(ev, EventStatus.SENT, '$server-1')
      return { event_id: '$server-1' }
    },
    cancelPendingEvent: (ev) => {
      cancelledEvent = ev.getTxnId()
      room.updatePendingEvent(ev, EventStatus.CANCELLED)
    },
  }

  // Cancel second message
  const cancelRes = cancelPendingOrUpload(client, room, txnQueued)
  assert.equal(cancelRes.cancelled, true)
  assert.equal(cancelledEvent, txnQueued)
  assert.equal(pendingCancel.status, EventStatus.CANCELLED)

  // Retry first message
  const resendRes = await resendOrSendPendingMessage(client, room, {
    txnId: txnFail,
    scopeKey: 's1',
    roomId,
    sender: myUserId,
    body: 'retry me',
    msgtype: 'm.text',
    createdAt: Date.now(),
    status: 'failed',
    retryable: true,
  })
  assert.equal(resendCalledWith, txnFail)
  assert.equal(resendRes.event_id, '$server-1')
  assert.equal(pendingFail.status, EventStatus.SENT)

  // Deliver remote echo matching txnId via handleRemoteEcho -> only ONE message in timeline, no pending duplicate!
  const remoteEcho = new sdk.MatrixEvent({
    type: sdk.EventType.RoomMessage,
    sender: myUserId,
    room_id: roomId,
    content: { msgtype: 'm.text', body: 'retry me' },
    event_id: '$server-1',
    origin_server_ts: Date.now(),
    unsigned: { transaction_id: txnFail },
  })
  room.handleRemoteEcho(remoteEcho, pendingFail)

  msgs = roomMessages(room)
  assert.equal(msgs.length, 1)
  assert.equal(msgs[0].id, '$server-1')
  assert.equal(msgs[0].status, 'sent')
  assert.ok(localEchoEvents.some((entry) => entry.status === EventStatus.CANCELLED))
  assert.ok(localEchoEvents.some((entry) => entry.status === EventStatus.SENT))
})

test('network/server error classification separates retryable Synapse restarts from permanent 4xx errors', () => {
  assert.equal(isRetryableSendError(Object.assign(new Error('Gateway'), { httpStatus: 502 })), true)
  assert.equal(isRetryableSendError(Object.assign(new Error('Rate limit'), { httpStatus: 429, errcode: 'M_LIMIT_EXCEEDED' })), true)
  assert.equal(isRetryableSendError(Object.assign(new Error('Network down'), { name: 'ConnectionError' })), true)
  assert.equal(isRetryableSendError(Object.assign(new Error('Forbidden'), { httpStatus: 403, errcode: 'M_FORBIDDEN' })), false)
  assert.equal(isRetryableSendError(Object.assign(new Error('Too large'), { httpStatus: 413, errcode: 'M_TOO_LARGE' })), false)
  assert.match(sanitizeSendErrorMessage({ errcode: 'M_TOO_LARGE', httpStatus: 413 }), /size limit/i)
})

test('encrypted attachments support integrity verification, upload cancel/timeout, 401 token refresh retry, and send-failure recovery without re-upload', async () => {
  setupBrowserEnv()
  const payloadBytes = new TextEncoder().encode('Confidential encrypted PDF bytes 123456')
  const file = new File([payloadBytes], 'report.pdf', { type: 'application/pdf' })
  const room = makeRoom()
  const storedBlobs = new Map()
  let uploadCalls = 0
  let sendCalls = 0

  const client = {
    getAccessToken: () => 'expired-token',
    mxcUrlToHttp: (mxc) => `https://chat.example.test/_matrix/client/v1/media/download/${mxc.slice(6)}`,
    uploadContent: async (blob, opts) => {
      uploadCalls += 1
      if (opts.abortController.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      const uri = `mxc://example.test/media-${uploadCalls}`
      storedBlobs.set(uri, new Uint8Array(await blob.arrayBuffer()))
      opts.progressHandler?.({ loaded: blob.size, total: blob.size })
      return { content_uri: uri }
    },
    cancelUpload: () => true,
    sendEvent: async (roomId, _type, content, txnId) => {
      sendCalls += 1
      if (sendCalls === 1) {
        throw Object.assign(new Error('Synapse restarting'), { httpStatus: 502 })
      }
      return { event_id: `$media-ev-${txnId}` }
    },
  }

  // Simulate upload succeeding followed by Synapse 502 on sendEvent -> recover without re-uploading!
  const txnId = createTransactionId()
  let savedUploadedContent = null
  await assert.rejects(
    sendEncryptedFile(client, room, file, {
      transactionId: txnId,
      onUploaded: (content) => { savedUploadedContent = content },
    }),
    /Synapse restarting/,
  )
  assert.equal(uploadCalls, 1)
  assert.ok(savedUploadedContent?.file?.url)

  const recovered = await resendOrSendPendingMessage(client, room, {
    txnId,
    scopeKey: 's1',
    roomId: room.roomId,
    sender: '@alice:example.test',
    body: 'report.pdf',
    msgtype: 'm.file',
    createdAt: Date.now(),
    status: 'failed',
    retryable: true,
    uploadedFileContent: savedUploadedContent,
  })
  assert.equal(uploadCalls, 1, 'recovery sends room event directly without re-uploading encrypted binary')
  assert.equal(recovered.event_id, `$media-ev-${txnId}`)

  // Download with 401 refresh retry + SHA-256 verification
  const realFetch = globalThis.fetch
  const realCreateObjectURL = URL.createObjectURL
  let fetchCount = 0
  let createdBlob = null
  let currentToken = 'expired-token'
  client.getAccessToken = () => currentToken
  URL.createObjectURL = (blob) => { createdBlob = blob; return 'blob:decrypted-ok' }

  const mxcUri = savedUploadedContent.file.url
  globalThis.fetch = async (_url, init) => {
    fetchCount += 1
    assert.ok(init.signal instanceof AbortSignal)
    if (fetchCount === 1) {
      return new Response('Unauthorized', { status: 401 })
    }
    assert.equal(init.headers.Authorization, 'Bearer refreshed-token')
    const bytes = storedBlobs.get(mxcUri)
    return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } })
  }

  const blobUrl = await decryptRoomAttachment(
    client,
    { userId: '@alice:example.test', deviceId: 'DEV1', accessToken: 'expired-token', homeserver: 'https://chat.example.test' },
    { ...savedUploadedContent.file, info: savedUploadedContent.info },
    {
      refreshSession: async () => {
        currentToken = 'refreshed-token'
        return { userId: '@alice:example.test', deviceId: 'DEV1', accessToken: 'refreshed-token', homeserver: 'https://chat.example.test' }
      },
    },
  )
  assert.equal(blobUrl, 'blob:decrypted-ok')
  assert.equal(fetchCount, 2)
  assert.deepEqual(new Uint8Array(await createdBlob.arrayBuffer()), payloadBytes)

  // Tampered ciphertext MUST fail SHA-256 integrity verification
  const tampered = new Uint8Array(storedBlobs.get(mxcUri))
  tampered[0] ^= 0xff
  globalThis.fetch = async () => new Response(tampered, { status: 200 })
  await assert.rejects(
    decryptRoomAttachment(
      client,
      { userId: '@alice:example.test', deviceId: 'DEV1', accessToken: 'refreshed-token', homeserver: 'https://chat.example.test' },
      { ...savedUploadedContent.file, info: savedUploadedContent.info },
    ),
    /SHA-256 mismatch/i,
  )

  // Oversized file guard rejects > 100 MB cleanly before arrayBuffer()
  const hugeFile = { name: 'huge.bin', size: 101 * 1024 * 1024, type: 'application/octet-stream', arrayBuffer: () => assert.fail('must not allocate arrayBuffer for oversized file') }
  await assert.rejects(sendEncryptedFile(client, room, hugeFile), /smaller than 100 MB/i)

  // Concurrent identical download deduplicates to a single fetch & decrypt
  let sharedFetchCount = 0
  let releaseFetch
  globalThis.fetch = async () => {
    sharedFetchCount += 1
    await new Promise((resolve) => { releaseFetch = resolve })
    const bytes = storedBlobs.get(mxcUri)
    return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } })
  }
  const downloadMeta = { ...savedUploadedContent.file, info: savedUploadedContent.info }
  const sessionObj = { userId: '@alice:example.test', deviceId: 'DEV1', accessToken: 'refreshed-token', homeserver: 'https://chat.example.test' }
  const d1 = decryptRoomAttachment(client, sessionObj, downloadMeta)
  const d2 = decryptRoomAttachment(client, sessionObj, downloadMeta)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(sharedFetchCount, 1, 'concurrent download reuses single fetch')
  releaseFetch()
  assert.equal(await d1, await d2)

  // Active upload cancellation triggers client.cancelUpload & rejects with AbortError
  let cancelUploadCalled = false
  const stallingClient = {
    ...client,
    cancelUpload: () => { cancelUploadCalled = true; return true },
    uploadContent: (_blob, opts) => new Promise((_resolve, reject) => {
      opts.abortController.signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true })
    }),
  }
  const cancelTxn = createTransactionId()
  const abortingUpload = sendEncryptedFile(stallingClient, room, file, { transactionId: cancelTxn })
  await new Promise((resolve) => setTimeout(resolve, 15))
  const cancelUploadOutcome = cancelPendingOrUpload(stallingClient, room, cancelTxn)
  assert.equal(cancelUploadOutcome.cancelled, true)
  assert.equal(cancelUploadCalled, true)
  await assert.rejects(abortingUpload, (error) => error instanceof DOMException && error.name === 'AbortError')

  globalThis.fetch = realFetch
  URL.createObjectURL = realCreateObjectURL
})

test('roomMessages synchronizes read receipts, deduplicates events, preserves edits/replies/reactions/redactions, and orders pending outbox after confirmed events', () => {
  const txnPending = createTransactionId()
  const ev1 = makeEvent({ id: '$m1', sender: '@alice:example.test', body: 'hi', timestamp: 1000 })
  const ev1Dup = makeEvent({ id: '$m1', sender: '@alice:example.test', body: 'hi', timestamp: 1000 })
  const ev2 = makeEvent({ id: '$m2', sender: '@bob:example.test', body: 'deleted original', timestamp: 2000, redacted: true })
  const ev3 = makeEvent({
    id: '$m3',
    sender: '@alice:example.test',
    body: 'updated answer',
    timestamp: 3000,
    edited: true,
    relatesTo: { 'm.in_reply_to': { event_id: '$m2' } },
  })
  const evReaction = makeEvent({
    id: '$r1',
    sender: '@bob:example.test',
    type: sdk.EventType.Reaction,
    body: undefined,
    relatesTo: { rel_type: 'm.annotation', event_id: '$m3', key: '🎉' },
  })
  const evReactionDup = makeEvent({
    id: '$r1',
    sender: '@bob:example.test',
    type: sdk.EventType.Reaction,
    body: undefined,
    relatesTo: { rel_type: 'm.annotation', event_id: '$m3', key: '🎉' },
  })
  const ev4Unread = makeEvent({ id: '$m4', sender: '@alice:example.test', body: 'latest unread', timestamp: 4000 })
  const sdkPending = makeEvent({
    id: `~!room:${txnPending}`,
    txnId: txnPending,
    sender: '@alice:example.test',
    body: 'queued offline message',
    timestamp: 5000,
    status: EventStatus.NOT_SENT,
    error: { httpStatus: 503, message: 'Service Unavailable' },
  })

  const room = makeRoom({
    timelineEvents: [ev1, ev1Dup, ev2, ev3, evReaction, evReactionDup, ev4Unread],
    pendingEvents: [sdkPending],
    readUpToEventId: '$m3',
  })

  const messages = roomMessages(room, [
    // Duplicate outbox item whose txnId matches sdkPending merges seamlessly without duplicate row
    {
      txnId: txnPending,
      scopeKey: 's1',
      roomId: room.roomId,
      sender: '@alice:example.test',
      body: 'queued offline message',
      msgtype: 'm.text',
      createdAt: 5000,
      status: 'failed',
      retryable: true,
      errorMessage: 'Connection lost',
    },
  ])

  assert.deepEqual(messages.map((m) => m.id), ['$m1', '$m3', '$m4', `~!room:${txnPending}`])
  assert.equal(messages[0].read, true)
  assert.equal(messages[1].edited, true)
  assert.equal(messages[1].read, true)
  assert.deepEqual(messages[1].replyTo, { sender: '@bob:example.test', body: 'Deleted message' })
  assert.deepEqual(messages[1].reactions, [{ key: '🎉', count: 1, mine: false }])
  assert.equal(Boolean(messages[2].read), false)
  assert.equal(messages[3].status, 'failed')
  assert.equal(Boolean(messages[3].read), false)
})

test('sanitizeSendErrorMessage strips URLs/MatrixError and sendEncryptedText enforces 1-10000 chars', async () => {
  assert.equal(
    sanitizeSendErrorMessage({ httpStatus: 502, message: 'MatrixError: [502] Bad Gateway (https://internal/_matrix/client/v3/send)' }),
    'The homeserver is temporarily unavailable. SA Chat will retry automatically.',
  )
  assert.equal(
    sanitizeSendErrorMessage(new Error('Failed to fetch https://internal/_matrix/client/v3/send')),
    'Connection lost before delivery. SA Chat will retry when reconnected.',
  )
  assert.equal(
    sanitizeSendErrorMessage(new Error('MatrixError: [400] Bad request (https://internal/x)')),
    'Could not deliver encrypted message yet.',
  )

  const encryptedRoom = { hasEncryptionStateEvent: () => true, roomId: '!enc:example.test' }
  const fakeClient = {}
  await assert.rejects(() => sendEncryptedText(fakeClient, encryptedRoom, '   '), /1–10,000 characters/)
  await assert.rejects(() => sendEncryptedText(fakeClient, encryptedRoom, 'a'.repeat(10_001)), /1–10,000 characters/)

  const css = fs.readFileSync(path.resolve('src/responsive.css'), 'utf8')
  assert.match(css, /\.bubble > span \{[^}]*white-space:\s*pre-wrap/)
})

const stagingUrl = process.env.SA_CHAT_STAGING_URL
if (stagingUrl) {
  test('integration: staging Synapse enforces txnId idempotency, typing, read receipts, and scrollback pagination', async () => {
    const loginRes = await fetch(`${stagingUrl}/_matrix/client/v3/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: 'qa_f02_user2' },
        password: 'QaRegPass2!2026',
      }),
    })
    assert.equal(loginRes.status, 200)
    const { access_token: token } = await loginRes.json()
    const roomId = '!XInU7Qi-8Jx31alsXx_YzSoNqDJ4C04V09D3gOuEiZk'
    const encodedRoom = encodeURIComponent(roomId)

    try {
      // 1. Transaction ID idempotency on Synapse (PUT same txnId twice -> same event_id)
      const txnId = createTransactionId()
      const payload = JSON.stringify({
        algorithm: 'm.megolm.v1.aes-sha2',
        ciphertext: 'AwgAEhAc_idempotency_test_payload',
        device_id: 'TESTDEV',
        sender_key: 'testkey',
        session_id: 'testsess',
      })
      const send1 = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodedRoom}/send/m.room.encrypted/${txnId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: payload,
      })
      assert.equal(send1.status, 200)
      const body1 = await send1.json()

      const send2 = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodedRoom}/send/m.room.encrypted/${txnId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: payload,
      })
      assert.equal(send2.status, 200)
      const body2 = await send2.json()
      assert.equal(body1.event_id, body2.event_id)

      // 2. Typing indicator & read receipt
      const typingRes = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodedRoom}/typing/${encodeURIComponent('@qa_f02_user2:localhost')}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ typing: false }),
      })
      assert.equal(typingRes.status, 200)

      const receiptRes = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodedRoom}/receipt/m.read/${encodeURIComponent(body1.event_id)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: '{}',
      })
      assert.equal(receiptRes.status, 200)

      // 3. Historical scrollback pagination
      const msgRes = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodedRoom}/messages?dir=b&limit=5`, {
        headers: { authorization: `Bearer ${token}` },
      })
      assert.equal(msgRes.status, 200)
      const msgBody = await msgRes.json()
      assert.ok(Array.isArray(msgBody.chunk))
      assert.ok(msgBody.chunk.length > 0)

      // Redact the synthetic idempotency test event so timeline stays clean
      await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodedRoom}/redact/${encodeURIComponent(body1.event_id)}/${createTransactionId()}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: '{}',
      })
    } finally {
      await fetch(`${stagingUrl}/_matrix/client/v3/logout`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      }).catch(() => undefined)
    }
  })
}
