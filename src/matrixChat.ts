import * as sdk from 'matrix-js-sdk'
import { decryptAttachment, encryptAttachment } from 'matrix-encrypt-attachment'
import type { IEncryptedFile } from 'matrix-encrypt-attachment'
import { isSecureOrTestContext } from './transportSecurity'
import { attachSecretStorageKeyStore, MatrixSecretStorageKeyStore, clearSecretStorageKeyStore } from './matrixSecretStorage'

export type MatrixSession = {
  userId: string
  accessToken: string
  refreshToken?: string
  deviceId: string
  homeserver: string
}

export type ChatMessage = {
  id: string
  sender: string
  timestamp: number
  body: string
  kind: string
  edited?: boolean
  attachment?: IEncryptedFile & { url: string; info?: { mimetype?: string; size?: number } }
  replyTo?: { sender: string; body: string }
  reactions?: Array<{ key: string; count: number; mine: boolean }>
  read?: boolean
}

const STORAGE_KEY = 'sa-chat.matrix-session'
const DEVICE_KEY = 'sa-chat.device-id'
export const MatrixEvents = {
  Sync: sdk.ClientEvent.Sync,
  Event: sdk.ClientEvent.Event,
  Room: sdk.ClientEvent.Room,
  AccountData: sdk.ClientEvent.AccountData,
  RoomTimeline: sdk.RoomEvent.Timeline,
  Receipt: sdk.RoomEvent.Receipt,
  Decrypted: sdk.MatrixEventEvent.Decrypted,
  Typing: sdk.RoomMemberEvent.Typing,
}

function requireSecureContext() {
  if (!isSecureOrTestContext()) {
    throw new Error('Use HTTPS for SA Chat. For private LAN testing only, enable the insecure test mode from the sign-in screen.')
  }
}

export function matrixBaseUrl() {
  return (import.meta.env.VITE_MATRIX_BASE_URL || window.location.origin).replace(/\/$/, '')
}

export function getSavedSession(): MatrixSession | null {
  try {
    const value = sessionStorage.getItem(STORAGE_KEY)
    return value ? JSON.parse(value) as MatrixSession : null
  } catch { return null }
}

function saveSession(session: MatrixSession) {
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session))
  localStorage.setItem(DEVICE_KEY, session.deviceId)
}

export function clearSavedSession() {
  sessionStorage.removeItem(STORAGE_KEY)
}

function deviceId() {
  const saved = localStorage.getItem(DEVICE_KEY)
  if (saved) return saved
  // randomUUID is restricted to secure contexts; getRandomValues still works
  // on a plain HTTP LAN origin and remains cryptographically strong.
  const random = new Uint8Array(10)
  crypto.getRandomValues(random)
  const created = `SAWEB_${Array.from(random, (value) => value.toString(16).padStart(2, '0')).join('')}`
  localStorage.setItem(DEVICE_KEY, created)
  return created
}

export async function connectMatrix(session: MatrixSession) {
  requireSecureContext()
  const secretStorageKeyStore = new MatrixSecretStorageKeyStore()
  const client = sdk.createClient({
    baseUrl: session.homeserver || matrixBaseUrl(),
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    userId: session.userId,
    deviceId: session.deviceId,
    verificationMethods: ['m.sas.v1'],
    cryptoCallbacks: secretStorageKeyStore.callbacks,
  })
  attachSecretStorageKeyStore(client, secretStorageKeyStore)
  if (session.refreshToken) {
    try {
      const refreshed = await client.refreshToken(session.refreshToken)
      session = { ...session, accessToken: refreshed.access_token, refreshToken: refreshed.refresh_token }
      client.setAccessToken(refreshed.access_token)
      client.http.opts.refreshToken = refreshed.refresh_token
      saveSession(session)
    } catch (error) {
      const errcode = (error as { errcode?: string })?.errcode
      if (errcode === 'M_UNKNOWN_TOKEN') {
        throw new Error('Your SA Chat session expired. Please sign in again. Your conversations remain on the homeserver.')
      }
      throw error
    }
  } else {
    try {
      await client.whoami()
    } catch (error) {
      if ((error as { errcode?: string })?.errcode === 'M_UNKNOWN_TOKEN') {
        throw new Error('Your SA Chat session expired. Please sign in again. Your conversations remain on the homeserver.')
      }
      throw error
    }
  }
  const storageId = `${session.userId}-${session.deviceId}`.replace(/[^a-zA-Z0-9_-]/g, '_')
  try {
    await client.initRustCrypto({ cryptoDatabasePrefix: `sa-chat-${storageId}` })
  } catch (error) {
    clearSecretStorageKeyStore(client)
    throw error
  }
  return client
}

export async function refreshMatrixSession(client: sdk.MatrixClient, session: MatrixSession) {
  const refreshToken = client.getRefreshToken() || session.refreshToken
  if (!refreshToken) {
    try { await client.whoami(); return session }
    catch (error) {
      if ((error as { errcode?: string })?.errcode === 'M_UNKNOWN_TOKEN') {
        throw new Error('Your SA Chat session expired. Please sign in again. Your conversations remain on the homeserver.')
      }
      throw error
    }
  }
  try {
    const refreshed = await client.refreshToken(refreshToken)
    const next = { ...session, accessToken: refreshed.access_token, refreshToken: refreshed.refresh_token }
    client.setAccessToken(refreshed.access_token)
    client.http.opts.refreshToken = refreshed.refresh_token
    saveSession(next)
    return next
  } catch (error) {
    const errcode = (error as { errcode?: string })?.errcode
    if (errcode === 'M_UNKNOWN_TOKEN') {
      throw new Error('Your SA Chat session expired. Please sign in again. Your conversations remain on the homeserver.')
    }
    throw error
  }
}

export async function signInMatrix(username: string, password: string): Promise<MatrixSession> {
  requireSecureContext()
  const client = sdk.createClient({ baseUrl: matrixBaseUrl() })
  const result = await client.loginRequest({
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user: username.trim() },
    password,
    device_id: deviceId(),
    initial_device_display_name: 'SA Chat Web',
    refresh_token: true,
  })
  const session = { userId: result.user_id, accessToken: result.access_token, refreshToken: result.refresh_token, deviceId: result.device_id, homeserver: matrixBaseUrl() }
  saveSession(session)
  return session
}

export async function registerMatrix(username: string, password: string, displayName: string, registrationToken: string): Promise<MatrixSession> {
  requireSecureContext()
  const client = sdk.createClient({ baseUrl: matrixBaseUrl() })
  const request = {
    username: username.trim(),
    password,
    initial_device_display_name: 'SA Chat Web',
    refresh_token: true,
  }
  const token = registrationToken.trim()
  if (!token) throw new Error('Enter the invitation token from your SA Chat admin.')
  let interactiveAuth!: sdk.InteractiveAuth<Awaited<ReturnType<typeof client.registerRequest>>>
  interactiveAuth = new sdk.InteractiveAuth({
    matrixClient: client,
    inputs: { registrationToken: token },
    supportedStages: ['m.login.registration_token', 'org.matrix.msc3231.login.registration_token', 'm.login.dummy'],
    doRequest: (auth) => client.registerRequest(auth ? { ...request, auth } : request),
    stateUpdated: (stage, status) => {
      if (status.errcode || status.error) {
        throw new Error(status.error || 'The homeserver rejected the invitation token.')
      }
      if (stage === 'm.login.registration_token' || stage === 'org.matrix.msc3231.login.registration_token') {
        void interactiveAuth.submitAuthDict({ type: stage, token })
        return
      }
      throw new Error(`The homeserver requested an unsupported registration step: ${stage}`)
    },
    requestEmailToken: async () => { throw new Error('Email verification is not configured for SA Chat.') },
  })
  const result = await interactiveAuth.attemptAuth()
  if (!result.access_token || !result.device_id) throw new Error('The homeserver registered the account but did not return a usable device session.')
  const session = { userId: result.user_id, accessToken: result.access_token, refreshToken: result.refresh_token, deviceId: result.device_id, homeserver: matrixBaseUrl() }
  saveSession(session)
  const authenticated = sdk.createClient({ baseUrl: session.homeserver, accessToken: session.accessToken, userId: session.userId, deviceId: session.deviceId })
  await authenticated.setDisplayName(displayName.trim())
  return session
}

export async function startMatrixSync(client: sdk.MatrixClient) {
  await client.startClient({ initialSyncLimit: 40 })
}

export function getDirectRooms(client: sdk.MatrixClient) {
  return client.getRooms().filter((room) => room.getMyMembership() === 'join')
}

export function roomTitle(room: sdk.Room, me: string) {
  if (room.name && room.name !== 'Empty Room') return room.name
  const member = room.getJoinedMembers().find((item) => item.userId !== me)
  return member?.name || member?.userId || 'Direct conversation'
}

function messageFromEvent(event: sdk.MatrixEvent): ChatMessage | null {
  if (event.getType() !== sdk.EventType.RoomMessage) return null
  const content = event.getContent()
  if (typeof content?.body !== 'string') return null
  const attachment = content.file && typeof content.file === 'object' && typeof content.file.url === 'string'
    ? { ...content.file, info: content.info } as ChatMessage['attachment']
    : undefined
  return {
    id: event.getId() ?? `${event.getSender()}-${event.getDate()?.getTime() ?? Date.now()}`,
    sender: event.getSender() ?? '',
    timestamp: event.getDate()?.getTime() ?? Date.now(),
    body: content.body,
    kind: content.msgtype ?? 'm.text',
    edited: Boolean(event.replacingEventId()),
    attachment,
  }
}

export function roomMessages(room: sdk.Room) {
  const events = room.getLiveTimeline().getEvents()
  const byId = new Map<string, sdk.MatrixEvent>()
  const reactions = new Map<string, Map<string, { count: number; mine: boolean }>>()
  const peerId = room.getJoinedMembers().find((member) => member.userId !== room.myUserId)?.userId
  const readEventId = peerId ? room.getEventReadUpTo(peerId) : null
  const readThroughIndex = readEventId ? events.findIndex((event) => event.getId() === readEventId) : -1
  for (const event of events) {
    const id = event.getId()
    if (id) byId.set(id, event)
    const relation = event.getContent()?.['m.relates_to']
    if (event.getType() !== sdk.EventType.Reaction || relation?.rel_type !== 'm.annotation' || typeof relation.event_id !== 'string' || typeof relation.key !== 'string') continue
    const groups = reactions.get(relation.event_id) ?? new Map<string, { count: number; mine: boolean }>()
    const current = groups.get(relation.key) ?? { count: 0, mine: false }
    current.count += 1
    current.mine ||= event.getSender() === room.myUserId
    groups.set(relation.key, current)
    reactions.set(relation.event_id, groups)
  }
  return events.map((event, index) => {
    const message = messageFromEvent(event)
    if (!message) return null
    const replyId = event.getContent()?.['m.relates_to']?.['m.in_reply_to']?.event_id
    const original = typeof replyId === 'string' ? byId.get(replyId) : undefined
    if (original) message.replyTo = { sender: original.getSender() ?? '', body: original.getContent()?.body ?? '' }
    const messageReactions = reactions.get(message.id)
    if (messageReactions) message.reactions = [...messageReactions].map(([key, value]) => ({ key, ...value }))
    if (message.sender === room.myUserId && readThroughIndex >= index) message.read = true
    return message
  }).filter((item): item is ChatMessage => item !== null)
}

export async function searchMatrixUsers(client: sdk.MatrixClient, term: string) {
  requireSecureContext()
  const result = await client.searchUserDirectory({ term: term.trim(), limit: 10 })
  const ownUserId = client.getUserId()?.toLowerCase()
  return result.results.filter((user) => user.user_id.toLowerCase() === term.trim().toLowerCase() && user.user_id.toLowerCase() !== ownUserId)
}

export async function createEncryptedDirectRoom(client: sdk.MatrixClient, targetUserId: string, title: string) {
  requireSecureContext()
  if (!/^@[^:\s]+:[^\s]+$/.test(targetUserId)) throw new Error('Enter a full Matrix ID, such as @alex:chat.example.com.')
  if (targetUserId.toLowerCase() === client.getUserId()?.toLowerCase()) throw new Error('You cannot start a direct chat with your own account.')
  const existingRoom = client.getRooms().find((room) => {
    const peerMembership = room.getMember(targetUserId)?.membership
    const participants = room.getMembers().filter((member) => member.membership === 'join' || member.membership === 'invite')
    return room.hasEncryptionStateEvent() && participants.length === 2 && ['join', 'invite'].includes(room.getMyMembership()) && ['join', 'invite'].includes(peerMembership ?? '')
  })
  if (existingRoom) return existingRoom.roomId
  const result = await client.createRoom({
    name: title,
    invite: [targetUserId],
    is_direct: true,
    visibility: sdk.Visibility.Private,
    preset: sdk.Preset.TrustedPrivateChat,
    initial_state: [{ type: sdk.EventType.RoomEncryption, state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
  })
  const encryption = await client.getStateEvent(result.room_id, sdk.EventType.RoomEncryption, '') as { algorithm?: string }
  if (encryption?.algorithm !== 'm.megolm.v1.aes-sha2') throw new Error('The homeserver did not confirm encryption for this room; no message was sent.')
  return result.room_id
}

export async function sendEncryptedText(client: sdk.MatrixClient, room: sdk.Room, body: string, replyToEventId?: string, transactionId?: string) {
  requireSecureContext()
  if (!room.hasEncryptionStateEvent()) throw new Error('Sending is blocked because this conversation is not encrypted.')
  if (replyToEventId) return client.sendMessage(room.roomId, { msgtype: sdk.MsgType.Text, body, 'm.relates_to': { 'm.in_reply_to': { event_id: replyToEventId } } } as never, transactionId)
  return client.sendTextMessage(room.roomId, body, transactionId)
}

export async function toggleMessageReaction(client: sdk.MatrixClient, room: sdk.Room, targetEventId: string, key: string) {
  requireSecureContext()
  if (!room.hasEncryptionStateEvent()) throw new Error('Reactions are blocked because this conversation is not encrypted.')
  const previous = room.getLiveTimeline().getEvents().find((event) => {
    const relation = event.getContent()?.['m.relates_to']
    return event.getSender() === client.getUserId() && relation?.rel_type === 'm.annotation' && relation?.event_id === targetEventId && relation?.key === key
  })
  if (previous?.getId()) return client.redactEvent(room.roomId, previous.getId()!)
  return client.sendEvent(room.roomId, sdk.EventType.Reaction, { 'm.relates_to': { rel_type: 'm.annotation', event_id: targetEventId, key } } as never)
}

export async function editEncryptedText(client: sdk.MatrixClient, room: sdk.Room, eventId: string, body: string) {
  requireSecureContext()
  if (!room.hasEncryptionStateEvent()) throw new Error('Editing is blocked because this conversation is not encrypted.')
  const original = room.getLiveTimeline().getEvents().find((event) => event.getId() === eventId)
  if (!original || original.getSender() !== client.getUserId()) throw new Error('You can edit only your own messages that are loaded in this conversation.')
  if (original.getContent().msgtype !== sdk.MsgType.Text) throw new Error('Only text messages can be edited.')
  const text = body.trim()
  if (!text || text.length > 10000) throw new Error('Messages must contain 1–10,000 characters.')
  return client.sendEvent(room.roomId, sdk.EventType.RoomMessage, {
    msgtype: sdk.MsgType.Text,
    body: `* ${text}`,
    'm.new_content': { msgtype: sdk.MsgType.Text, body: text },
    'm.relates_to': { rel_type: sdk.RelationType.Replace, event_id: eventId },
  } as never)
}

export async function redactOwnMessage(client: sdk.MatrixClient, room: sdk.Room, eventId: string) {
  requireSecureContext()
  if (!room.hasEncryptionStateEvent()) throw new Error('Deleting messages is blocked because this conversation is not encrypted.')
  const original = room.getLiveTimeline().getEvents().find((event) => event.getId() === eventId)
  if (!original || original.getSender() !== client.getUserId()) throw new Error('You can delete only your own messages that are loaded in this conversation.')
  return client.redactEvent(room.roomId, eventId)
}

export async function removeDirectConversation(client: sdk.MatrixClient, room: sdk.Room) {
  requireSecureContext()
  if (!['join', 'invite'].includes(room.getMyMembership())) throw new Error('This conversation is no longer active on your account.')
  await client.leave(room.roomId)
  await client.forget(room.roomId)
}

export async function sendEncryptedFile(client: sdk.MatrixClient, room: sdk.Room, file: File, onProgress?: (loaded: number, total: number) => void) {
  requireSecureContext()
  if (!globalThis.crypto?.subtle) throw new Error('Encrypted file attachments require HTTPS. Text testing mode does not enable insecure file encryption.')
  if (!room.hasEncryptionStateEvent()) throw new Error('Sending is blocked because this conversation is not encrypted.')
  if (file.size > 100 * 1024 * 1024) throw new Error('Files must be smaller than 100 MB.')
  const encrypted = await encryptAttachment(await file.arrayBuffer())
  const upload = await client.uploadContent(new Blob([encrypted.data], { type: 'application/octet-stream' }), {
    type: 'application/octet-stream',
    includeFilename: false,
    progressHandler: ({ loaded, total }) => { if (total) onProgress?.(loaded, total) },
  })
  const msgtype = file.type.startsWith('image/') ? sdk.MsgType.Image : file.type.startsWith('video/') ? sdk.MsgType.Video : file.type.startsWith('audio/') ? sdk.MsgType.Audio : sdk.MsgType.File
  const content = {
    msgtype,
    body: file.name,
    file: { ...encrypted.info, url: upload.content_uri },
    info: { size: file.size, mimetype: file.type || 'application/octet-stream' },
  }
  return client.sendEvent(room.roomId, sdk.EventType.RoomMessage, content as never)
}

export async function decryptRoomAttachment(client: sdk.MatrixClient, session: MatrixSession, attachment: NonNullable<ChatMessage['attachment']>) {
  if (!globalThis.crypto?.subtle) throw new Error('Encrypted file attachments can only be decrypted over HTTPS.')
  const mediaUrl = client.mxcUrlToHttp(attachment.url, undefined, undefined, undefined, false, false, true)
  if (!mediaUrl) throw new Error('Attachment URL is invalid.')
  const accessToken = client.getAccessToken() || session.accessToken
  const response = await fetch(mediaUrl, { headers: { Authorization: `Bearer ${accessToken}` } })
  if (!response.ok) throw new Error('Could not download the encrypted attachment.')
  const plaintext = await decryptAttachment(await response.arrayBuffer(), attachment)
  return URL.createObjectURL(new Blob([plaintext], { type: attachment.info?.mimetype || 'application/octet-stream' }))
}

const KEY_EXPORT_FORMAT = 'sa-chat-encrypted-room-keys-v1'
const KEY_EXPORT_ITERATIONS = 310_000

function encodeBase64(bytes: Uint8Array) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function decodeBase64(value: string) {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}

async function deriveRoomKeyFileKey(passphrase: string, salt: Uint8Array) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: KEY_EXPORT_ITERATIONS, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function exportEncryptedRoomKeys(client: sdk.MatrixClient, passphrase: string) {
  requireSecureContext()
  if (!crypto.subtle) throw new Error('Encryption key export requires HTTPS.')
  if (passphrase.trim().length < 12) throw new Error('Choose a recovery passphrase with at least 12 characters.')
  const cryptoApi = client.getCrypto()
  if (!cryptoApi) throw new Error('This device’s encryption store is not ready.')
  const roomKeys = await cryptoApi.exportRoomKeysAsJson()
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveRoomKeyFileKey(passphrase, salt)
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(roomKeys))
  return JSON.stringify({ format: KEY_EXPORT_FORMAT, iterations: KEY_EXPORT_ITERATIONS, salt: encodeBase64(salt), iv: encodeBase64(iv), ciphertext: encodeBase64(new Uint8Array(ciphertext)) }, null, 2)
}

export async function importEncryptedRoomKeys(client: sdk.MatrixClient, fileContents: string, passphrase: string) {
  requireSecureContext()
  if (!crypto.subtle) throw new Error('Encryption key import requires HTTPS.')
  if (passphrase.trim().length < 12) throw new Error('Enter the recovery passphrase used when exporting these keys.')
  let envelope: { format?: string; iterations?: number; salt?: string; iv?: string; ciphertext?: string }
  try { envelope = JSON.parse(fileContents) as typeof envelope }
  catch { throw new Error('This is not a valid SA Chat key export file.') }
  if (envelope.format !== KEY_EXPORT_FORMAT || envelope.iterations !== KEY_EXPORT_ITERATIONS || !envelope.salt || !envelope.iv || !envelope.ciphertext) {
    throw new Error('This is not a supported SA Chat key export file.')
  }
  if (fileContents.length > 20 * 1024 * 1024) throw new Error('The key export file is unexpectedly large.')
  let keyJson: string
  try {
    const key = await deriveRoomKeyFileKey(passphrase, decodeBase64(envelope.salt))
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decodeBase64(envelope.iv) }, key, decodeBase64(envelope.ciphertext))
    keyJson = new TextDecoder().decode(plaintext)
  } catch { throw new Error('Could not unlock this key file. Check the passphrase and try again.') }
  let keyCount = 0
  try {
    const keys = JSON.parse(keyJson)
    if (!Array.isArray(keys)) throw new Error()
    keyCount = keys.length
  } catch { throw new Error('The unlocked key file is damaged or invalid.') }
  const cryptoApi = client.getCrypto()
  if (!cryptoApi) throw new Error('This device’s encryption store is not ready.')
  await cryptoApi.importRoomKeysAsJson(keyJson)
  await Promise.all(client.getRooms().map((room) => room.decryptAllEvents().catch(() => undefined)))
  return keyCount
}

export async function signOutMatrix(client: sdk.MatrixClient) {
  client.stopClient()
  try { await client.logout() } finally { clearSavedSession() }
}
