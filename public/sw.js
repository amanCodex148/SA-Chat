const SW_PREFS_CACHE = 'sa-chat-sw-state-v1'
const SW_PREFS_URL = '/_sa_chat_sw_internal/prefs.json'
const SW_SEEN_EVENTS_URL = '/_sa_chat_sw_internal/seen-events.json'
const MAX_SEEN_EVENT_IDS = 500
const SEEN_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000

const seenEventIds = new Map()
let seenLoaded = false
let inMemoryPrefs = {
  userId: null,
  osEnabled: false,
  backgroundPushEnabled: false,
  showMessagePreview: false,
  mutedRoomIds: [],
}

function pruneSeenEventIds(now = Date.now()) {
  const cutoff = now - SEEN_EVENT_TTL_MS
  for (const [id, ts] of seenEventIds.entries()) {
    if (typeof ts !== 'number' || ts < cutoff) {
      seenEventIds.delete(id)
    }
  }
  while (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
    const oldest = seenEventIds.keys().next().value
    if (!oldest) break
    seenEventIds.delete(oldest)
  }
}

async function loadSeenEventIds() {
  if (seenLoaded) return
  seenLoaded = true
  try {
    const cache = await caches.open(SW_PREFS_CACHE)
    const response = await cache.match(SW_SEEN_EVENTS_URL)
    if (response) {
      const parsed = await response.json()
      if (parsed && typeof parsed === 'object') {
        for (const [id, ts] of Object.entries(parsed)) {
          if (id && typeof ts === 'number' && Number.isFinite(ts) && !seenEventIds.has(id)) {
            seenEventIds.set(id, ts)
          }
        }
        pruneSeenEventIds()
      }
    }
  } catch {
    // Ignore cache read failures
  }
}

async function persistSeenEventIds() {
  try {
    const cache = await caches.open(SW_PREFS_CACHE)
    const obj = {}
    for (const [id, ts] of seenEventIds.entries()) {
      obj[id] = ts
    }
    await cache.put(
      SW_SEEN_EVENTS_URL,
      new Response(JSON.stringify(obj), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }),
    )
  } catch {
    // Ignore cache write failures
  }
}

async function rememberSeenEventId(eventId) {
  if (!eventId || typeof eventId !== 'string') return true
  await loadSeenEventIds()
  const now = Date.now()
  const existing = seenEventIds.get(eventId)
  if (typeof existing === 'number' && now - existing <= SEEN_EVENT_TTL_MS) {
    return false
  }
  seenEventIds.delete(eventId)
  seenEventIds.set(eventId, now)
  pruneSeenEventIds(now)
  await persistSeenEventIds()
  return true
}

function normalizePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    userId: typeof src.userId === 'string' && src.userId ? src.userId : null,
    osEnabled: Boolean(src.osEnabled),
    backgroundPushEnabled: Boolean(src.backgroundPushEnabled),
    showMessagePreview: Boolean(src.showMessagePreview),
    mutedRoomIds: Array.isArray(src.mutedRoomIds)
      ? [...new Set(src.mutedRoomIds.filter((id) => typeof id === 'string' && id.length > 0))]
      : [],
  }
}

async function readPrefs() {
  try {
    const cache = await caches.open(SW_PREFS_CACHE)
    const response = await cache.match(SW_PREFS_URL)
    if (response) {
      const parsed = normalizePrefs(await response.json())
      inMemoryPrefs = parsed
      return parsed
    }
  } catch {
    // Ignore cache read failures
  }
  return inMemoryPrefs
}

async function writePrefs(raw) {
  const normalized = normalizePrefs(raw)
  inMemoryPrefs = normalized
  try {
    const cache = await caches.open(SW_PREFS_CACHE)
    await cache.put(
      SW_PREFS_URL,
      new Response(JSON.stringify(normalized), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }),
    )
  } catch {
    // Ignore cache write failures
  }
  return normalized
}

async function clearPrefs() {
  inMemoryPrefs = normalizePrefs(null)
  seenEventIds.clear()
  seenLoaded = false
  try {
    await caches.delete(SW_PREFS_CACHE)
  } catch {
    // Ignore cache deletion failures
  }
}

function buildTag(roomId, eventId) {
  if (typeof eventId === 'string' && eventId) {
    return `sa-chat-event-${eventId}`
  }
  if (typeof roomId === 'string' && roomId) {
    return `sa-chat-room-${roomId}`
  }
  return 'sa-chat-notification'
}

async function askOpenClientsToResolvePush(roomId, eventId) {
  const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  if (!windowClients.length) return null

  const queries = windowClients.map(
    (client) =>
      new Promise((resolve) => {
        const channel = new MessageChannel()
        const timer = setTimeout(() => {
          channel.port1.onmessage = null
          resolve(null)
        }, 1400)
        channel.port1.onmessage = (msgEvent) => {
          clearTimeout(timer)
          channel.port1.onmessage = null
          resolve(msgEvent.data && typeof msgEvent.data === 'object' ? msgEvent.data : null)
        }
        try {
          client.postMessage(
            {
              type: 'SA_CHAT_RESOLVE_PUSH_EVENT',
              roomId: roomId || '',
              eventId: eventId || '',
            },
            [channel.port2],
          )
        } catch {
          clearTimeout(timer)
          resolve(null)
        }
      }),
  )

  const results = await Promise.all(queries)
  for (const res of results) {
    if (!res) continue
    if (res.suppress || res.handled || res.muted) return { suppress: true }
  }
  for (const res of results) {
    if (res && typeof res.title === 'string' && typeof res.body === 'string') {
      return {
        suppress: false,
        title: res.title,
        body: res.body,
        silent: Boolean(res.silent),
      }
    }
  }
  return null
}

self.addEventListener('install', () => {
  // First installation activates automatically per spec; subsequent updates
  // stay in the waiting state until the user explicitly sends SA_CHAT_ACTIVATE_UPDATE.
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(
        keys
          .filter((key) => key.startsWith('sa-chat-') && key !== SW_PREFS_CACHE)
          .map((key) => caches.delete(key)),
      )
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('message', (event) => {
  const data = event.data && typeof event.data === 'object' ? event.data : null
  if (!data || typeof data.type !== 'string') return
  const reply = (payload) => {
    if (event.ports && event.ports[0]) {
      try {
        event.ports[0].postMessage(payload)
      } catch {
        // Ignore closed MessagePort
      }
    }
  }

  if (data.type === 'SA_CHAT_ACTIVATE_UPDATE') {
    const source = event.source
    const isSameOriginWindow = (() => {
      if (!source || typeof source !== 'object') return false
      if (source.type !== 'window') return false
      if (typeof source.url !== 'string' || !source.url) return false
      try {
        return new URL(source.url).origin === self.location.origin
      } catch {
        return false
      }
    })()
    if (!isSameOriginWindow) {
      reply({ ok: false, reason: 'unauthorized_source' })
      return
    }
    self.skipWaiting()
    reply({ ok: true })
    return
  }

  if (data.type === 'SA_CHAT_SYNC_PREFS') {
    event.waitUntil(
      writePrefs(data.prefs).then(() => reply({ ok: true })),
    )
    return
  }

  if (data.type === 'SA_CHAT_CLEAR_PREFS') {
    event.waitUntil(
      clearPrefs().then(() => reply({ ok: true })),
    )
    return
  }

  if (data.type === 'SA_CHAT_MARK_EVENT_SEEN') {
    if (typeof data.eventId === 'string' && data.eventId) {
      event.waitUntil(rememberSeenEventId(data.eventId).then(() => reply({ ok: true })))
    } else {
      reply({ ok: true })
    }
    return
  }

  if (data.type === 'SA_CHAT_SHOW_NOTIFICATION') {
    const payload = data.payload && typeof data.payload === 'object' ? data.payload : {}
    const eventId = typeof payload.eventId === 'string' ? payload.eventId : ''
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : ''
    const title = typeof payload.title === 'string' && payload.title ? payload.title : 'SA Chat'
    const body = typeof payload.body === 'string' && payload.body ? payload.body : 'New encrypted message'
    const tag = typeof payload.tag === 'string' && payload.tag ? payload.tag : buildTag(roomId, eventId)

    event.waitUntil(
      (async () => {
        if (eventId && !(await rememberSeenEventId(eventId))) {
          reply({ ok: true, shown: false, reason: 'duplicate' })
          return
        }
        await self.registration.showNotification(title, {
          body,
          tag,
          renotify: Boolean(payload.renotify),
          silent: Boolean(payload.silent),
          data: {
            roomId,
            eventId,
            kind: typeof payload.kind === 'string' ? payload.kind : 'message',
          },
        })
        reply({ ok: true, shown: true })
      })().catch((err) => {
        reply({ ok: false, shown: false, reason: err instanceof Error ? err.message : 'Notification failed' })
      }),
    )
  }
})

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let payload = {}
      if (event.data) {
        try {
          payload = event.data.json()
        } catch {
          try {
            const rawText = event.data.text()
            payload = JSON.parse(rawText)
          } catch {
            payload = {}
          }
        }
      }
      if (!payload || typeof payload !== 'object') payload = {}

      const eventId = typeof payload.event_id === 'string' ? payload.event_id : ''
      const roomId = typeof payload.room_id === 'string' ? payload.room_id : ''
      const unread = typeof payload.unread === 'number' && Number.isFinite(payload.unread) ? payload.unread : null

      if (eventId && !(await rememberSeenEventId(eventId))) {
        return
      }

      const prefs = await readPrefs()
      if (roomId && prefs.mutedRoomIds.includes(roomId)) {
        return
      }

      const clientResolution = await askOpenClientsToResolvePush(roomId, eventId)
      if (clientResolution && clientResolution.suppress) {
        return
      }

      let title = 'SA Chat'
      let body = unread !== null && unread > 1 ? `New encrypted messages (${unread} unread)` : 'New encrypted message'
      let silent = false

      if (clientResolution && clientResolution.title && clientResolution.body) {
        title = clientResolution.title
        body = clientResolution.body
        silent = Boolean(clientResolution.silent)
      }

      await self.registration.showNotification(title, {
        body,
        tag: buildTag(roomId, eventId),
        silent,
        data: {
          roomId,
          eventId,
          source: 'push',
        },
      })
    })(),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const data = event.notification.data && typeof event.notification.data === 'object'
    ? event.notification.data
    : {}
  const roomId = typeof data.roomId === 'string' ? data.roomId : ''
  const eventId = typeof data.eventId === 'string' ? data.eventId : ''

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      if (windowClients.length > 0) {
        const preferred =
          windowClients.find((c) => 'visibilityState' in c && c.visibilityState === 'visible') || windowClients[0]
        try {
          await preferred.focus()
        } catch {
          // Ignore focus errors in backgrounded environments
        }
        for (const client of windowClients) {
          client.postMessage({
            type: 'SA_CHAT_OPEN_CONVERSATION',
            roomId,
            eventId,
          })
        }
        return
      }
      const targetUrl = roomId ? `/?openRoom=${encodeURIComponent(roomId)}` : '/'
      await self.clients.openWindow(targetUrl)
    })(),
  )
})

self.addEventListener('notificationclose', (event) => {
  const data = event.notification.data && typeof event.notification.data === 'object'
    ? event.notification.data
    : {}
  const roomId = typeof data.roomId === 'string' ? data.roomId : ''
  const eventId = typeof data.eventId === 'string' ? data.eventId : ''

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        client.postMessage({
          type: 'SA_CHAT_NOTIFICATION_CLOSED',
          roomId,
          eventId,
        })
      }
    }),
  )
})
