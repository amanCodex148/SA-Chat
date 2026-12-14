export type ScheduledMessage = {
  id: string
  userId: string
  roomId: string
  body: string
  sendAt: number
  createdAt: number
  replyTo?: string
}

type StoredItem = { id: string; userId: string; iv: number[]; ciphertext: number[] }
type StoredKey = { id: 'encryption-key'; key: CryptoKey }

const databaseName = 'sa-chat-scheduled-messages'
let databasePromise: Promise<IDBDatabase> | undefined
let cachedIndexedDb: IDBFactory | undefined

function openDatabase() {
  if (cachedIndexedDb !== indexedDB) {
    databasePromise = undefined
    cachedIndexedDb = indexedDB
  }
  databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1)
    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains('messages')) database.createObjectStore('messages', { keyPath: 'id' })
      if (!database.objectStoreNames.contains('keys')) database.createObjectStore('keys', { keyPath: 'id' })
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
      reject(request.error ?? new Error('Could not open local scheduled-message storage.'))
    }
    request.onblocked = () => {
      databasePromise = undefined
      reject(new Error('Scheduled-message storage is blocked by another tab.'))
    }
  })
  return databasePromise
}

function requestResult<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Local scheduled-message storage failed.'))
  })
}

async function getEncryptionKey(database: IDBDatabase) {
  const existing = await requestResult(database.transaction('keys', 'readonly').objectStore('keys').get('encryption-key')) as StoredKey | undefined
  if (existing) return existing.key
  const generated = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  try {
    const transaction = database.transaction('keys', 'readwrite')
    transaction.objectStore('keys').add({ id: 'encryption-key', key: generated } satisfies StoredKey)
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('Could not save the scheduled-message key.'))
    })
    return generated
  } catch {
    const winner = await requestResult(database.transaction('keys', 'readonly').objectStore('keys').get('encryption-key')) as StoredKey | undefined
    if (winner) return winner.key
    throw new Error('Could not initialize local scheduled-message encryption.')
  }
}

export async function saveScheduledMessage(message: ScheduledMessage) {
  const database = await openDatabase()
  const key = await getEncryptionKey(database)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plaintext = new TextEncoder().encode(JSON.stringify(message))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext)
  await requestResult(database.transaction('messages', 'readwrite').objectStore('messages').put({
    id: message.id,
    userId: message.userId,
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(ciphertext)),
  } satisfies StoredItem))
}

export async function loadScheduledMessages(userId: string) {
  const database = await openDatabase()
  const records = await requestResult(database.transaction('messages', 'readonly').objectStore('messages').getAll()) as StoredItem[]
  const matching = records.filter((record) => record.userId === userId)
  if (!matching.length) return []
  const key = await getEncryptionKey(database)
  const messages: ScheduledMessage[] = []
  for (const record of matching) {
    try {
      const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(record.iv) }, key, new Uint8Array(record.ciphertext))
      messages.push(JSON.parse(new TextDecoder().decode(plaintext)) as ScheduledMessage)
    } catch {
      // Preserve unreadable records rather than deleting a message that may be recoverable.
    }
  }
  return messages.sort((left, right) => left.sendAt - right.sendAt)
}

export async function removeScheduledMessage(id: string) {
  const database = await openDatabase()
  await requestResult(database.transaction('messages', 'readwrite').objectStore('messages').delete(id))
}

/**
 * Remove pending scheduled messages for a signed-out user (or all users when omitted)
 * and purge the local AES wrapping key if no scheduled messages remain.
 */
export async function clearScheduledMessages(userId?: string): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0
  const database = await openDatabase()
  const records = await requestResult(database.transaction('messages', 'readonly').objectStore('messages').getAll()) as StoredItem[]
  const targets = userId ? records.filter((record) => record.userId === userId) : records
  if (!targets.length && records.length) {
    database.close?.()
    databasePromise = undefined
    return 0
  }
  const transaction = database.transaction(['messages', 'keys'], 'readwrite')
  const messageStore = transaction.objectStore('messages')
  for (const record of targets) {
    messageStore.delete(record.id)
  }
  if (targets.length === records.length) {
    transaction.objectStore('keys').clear()
  }
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('Could not clear scheduled messages.'))
    transaction.onabort = () => reject(transaction.error ?? new Error('Clearing scheduled messages was aborted.'))
  })
  database.close?.()
  databasePromise = undefined
  return targets.length
}
