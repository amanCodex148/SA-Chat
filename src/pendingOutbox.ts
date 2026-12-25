export type MessageDeliveryStatus = 'sending' | 'queued' | 'sent' | 'failed' | 'cancelled'

export type PendingAttachmentMeta = {
  name: string
  mimetype: string
  size: number
}

export type PersistedPendingMessage = {
  txnId: string
  scopeKey: string
  roomId: string
  sender: string
  body: string
  msgtype: string
  replyToEventId?: string
  createdAt: number
  status: Exclude<MessageDeliveryStatus, 'sent'>
  retryable: boolean
  errorMessage?: string
  sentEventId?: string
  pendingAttachment?: PendingAttachmentMeta
  uploadedFileContent?: Record<string, unknown>
}

type StoredPendingItem = {
  txnId: string
  scopeKey: string
  iv: number[]
  ciphertext: number[]
}

type StoredPendingKey = {
  id: 'outbox-encryption-key'
  key: CryptoKey
}

const DATABASE_NAME = 'sa-chat-pending-outbox'
let databasePromise: Promise<IDBDatabase> | undefined
let cachedIndexedDb: IDBFactory | undefined

/**
 * Generate a collision-free transaction identifier for Matrix send idempotency.
 */
export function createTransactionId(): string {
  const cryptoObj = globalThis.crypto
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID()
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    cryptoObj.getRandomValues(bytes)
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  throw new Error('Cryptographically secure random UUID generation is unavailable in this environment.')
}

export function mapSdkStatusToDeliveryStatus(status: string | null | undefined): MessageDeliveryStatus {
  switch (status) {
    case 'queued':
      return 'queued'
    case 'encrypting':
    case 'sending':
      return 'sending'
    case 'not_sent':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'sent':
    default:
      return 'sent'
  }
}

const NON_RETRYABLE_ERRCODES = new Set([
  'M_FORBIDDEN',
  'M_UNKNOWN_TOKEN',
  'M_TOO_LARGE',
  'M_BAD_JSON',
  'M_NOT_JSON',
  'M_UNRECOGNIZED',
  'M_INVALID_PARAM',
  'M_NOT_FOUND',
  'M_GUEST_ACCESS_FORBIDDEN',
])

export function isRetryableSendError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true
  const candidate = error as { httpStatus?: unknown; status?: unknown; errcode?: unknown; name?: unknown }
  const status = typeof candidate.httpStatus === 'number'
    ? candidate.httpStatus
    : typeof candidate.status === 'number'
      ? candidate.status
      : undefined
  if (status !== undefined) {
    if (status === 408 || status === 429 || status >= 500 || status === 0) return true
    if (status >= 400 && status < 500) return false
  }
  const errcode = typeof candidate.errcode === 'string' ? candidate.errcode : ''
  if (NON_RETRYABLE_ERRCODES.has(errcode)) return false
  const name = typeof candidate.name === 'string' ? candidate.name : ''
  if (NON_RETRYABLE_ERRCODES.has(name)) return false
  return true
}

export function sanitizeSendErrorMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const candidate = error as { errcode?: unknown; name?: unknown; httpStatus?: unknown; status?: unknown; message?: unknown }
    const status = typeof candidate.httpStatus === 'number'
      ? candidate.httpStatus
      : typeof candidate.status === 'number'
        ? candidate.status
        : undefined
    if (candidate.errcode === 'M_TOO_LARGE' || status === 413) {
      return 'This message or attachment exceeds the server size limit.'
    }
    if (candidate.errcode === 'M_FORBIDDEN') {
      return 'You do not have permission to send messages in this conversation.'
    }
    if (candidate.errcode === 'M_LIMIT_EXCEEDED' || status === 429) {
      return 'Rate limit reached. SA Chat will retry shortly.'
    }
    if (typeof status === 'number' && status >= 500) {
      return 'The homeserver is temporarily unavailable. SA Chat will retry automatically.'
    }
    const rawMsg = typeof candidate.message === 'string' ? candidate.message : ''
    if (candidate.name === 'ConnectionError' || /failed to fetch|networkerror|load failed|fetch failed|network/i.test(rawMsg)) {
      return 'Connection lost before delivery. SA Chat will retry when reconnected.'
    }
  }
  if (error instanceof Error && error.message.trim() && !/MatrixError:|https?:\/\//i.test(error.message)) {
    return error.message.trim().slice(0, 240)
  }
  return 'Could not deliver encrypted message yet.'
}

function canUseOutboxStorage(): boolean {
  return typeof indexedDB !== 'undefined' && Boolean(globalThis.crypto?.subtle)
}

function openOutboxDatabase(): Promise<IDBDatabase> {
  if (cachedIndexedDb !== indexedDB) {
    databasePromise = undefined
    cachedIndexedDb = indexedDB
  }
  databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1)
    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains('messages')) {
        database.createObjectStore('messages', { keyPath: 'txnId' })
      }
      if (!database.objectStoreNames.contains('keys')) {
        database.createObjectStore('keys', { keyPath: 'id' })
      }
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => {
        db.close?.()
        databasePromise = undefined
      }
      resolve(db)
    }
    request.onerror = () => {
      databasePromise = undefined
      reject(request.error ?? new Error('Could not open local encrypted outbox storage.'))
    }
    request.onblocked = () => {
      databasePromise = undefined
      reject(new Error('Encrypted outbox storage is blocked by another tab.'))
    }
  })
  return databasePromise
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Encrypted outbox storage failed.'))
  })
}

async function getOutboxEncryptionKey(database: IDBDatabase): Promise<CryptoKey> {
  const existing = await requestResult(
    database.transaction('keys', 'readonly').objectStore('keys').get('outbox-encryption-key'),
  ) as StoredPendingKey | undefined
  if (existing) return existing.key

  const generated = await globalThis.crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
  try {
    const transaction = database.transaction('keys', 'readwrite')
    transaction.objectStore('keys').add({ id: 'outbox-encryption-key', key: generated } satisfies StoredPendingKey)
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('Could not save outbox key.'))
    })
    return generated
  } catch {
    const winner = await requestResult(
      database.transaction('keys', 'readonly').objectStore('keys').get('outbox-encryption-key'),
    ) as StoredPendingKey | undefined
    if (winner) return winner.key
    throw new Error('Could not initialize encrypted outbox key.')
  }
}

export async function savePendingOutboxMessage(message: PersistedPendingMessage): Promise<void> {
  if (!canUseOutboxStorage()) return
  const database = await openOutboxDatabase()
  const key = await getOutboxEncryptionKey(database)
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const plaintext = new TextEncoder().encode(JSON.stringify(message))
  const ciphertext = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext)
  await requestResult(
    database.transaction('messages', 'readwrite').objectStore('messages').put({
      txnId: message.txnId,
      scopeKey: message.scopeKey,
      iv: Array.from(iv),
      ciphertext: Array.from(new Uint8Array(ciphertext)),
    } satisfies StoredPendingItem),
  )
}

export async function loadPendingOutboxMessages(scopeKey: string): Promise<PersistedPendingMessage[]> {
  if (!canUseOutboxStorage() || !scopeKey) return []
  const database = await openOutboxDatabase()
  const records = await requestResult(
    database.transaction('messages', 'readonly').objectStore('messages').getAll(),
  ) as StoredPendingItem[]
  const matching = records.filter((record) => record.scopeKey === scopeKey)
  if (!matching.length) return []
  const key = await getOutboxEncryptionKey(database)
  const restored: PersistedPendingMessage[] = []
  for (const record of matching) {
    try {
      const plaintext = await globalThis.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: new Uint8Array(record.iv) },
        key,
        new Uint8Array(record.ciphertext),
      )
      const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as PersistedPendingMessage
      if (parsed && typeof parsed.txnId === 'string' && parsed.scopeKey === scopeKey) {
        restored.push(parsed)
      }
    } catch {
      // Preserve records if key rotation or transient decode occurs rather than silently deleting.
    }
  }
  return restored.sort((left, right) => left.createdAt - right.createdAt)
}

export async function removePendingOutboxMessage(txnId: string): Promise<void> {
  if (!canUseOutboxStorage() || !txnId) return
  const database = await openOutboxDatabase()
  await requestResult(database.transaction('messages', 'readwrite').objectStore('messages').delete(txnId))
}

/**
 * Remove persisted pending outbox entries for the signed-out session scope (or all scopes if omitted),
 * and purge the local AES-GCM wrapping key if no encrypted outbox items remain.
 */
export async function clearPendingOutbox(scopeKey?: string): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0
  const database = await openOutboxDatabase()
  const records = await requestResult(
    database.transaction('messages', 'readonly').objectStore('messages').getAll(),
  ) as StoredPendingItem[]
  const targets = scopeKey ? records.filter((record) => record.scopeKey === scopeKey) : records
  if (!targets.length && records.length) {
    database.close?.()
    databasePromise = undefined
    return 0
  }
  const transaction = database.transaction(['messages', 'keys'], 'readwrite')
  const messageStore = transaction.objectStore('messages')
  for (const record of targets) {
    messageStore.delete(record.txnId)
  }
  if (targets.length === records.length) {
    transaction.objectStore('keys').clear()
  }
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('Could not clear pending outbox.'))
    transaction.onabort = () => reject(transaction.error ?? new Error('Clearing pending outbox was aborted.'))
  })
  database.close?.()
  databasePromise = undefined
  return targets.length
}
