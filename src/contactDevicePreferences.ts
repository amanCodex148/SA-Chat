import { normalizeDeviceDisplayName } from './matrixDevices.ts'

export const CONTACT_DEVICE_ALIASES_STORAGE_KEY = 'sa-chat.contact-device-aliases.v1'
export const CONTACT_HIDDEN_DEVICES_STORAGE_KEY = 'sa-chat.contact-hidden-devices.v1'

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export type RemoteDeviceAliasRecord = {
  alias: string
  updatedAt: number
}

export type HiddenRemoteDeviceRecord = {
  deviceId: string
  originalName?: string
  hiddenAt: number
}

export type ResolvedDeviceDisplay = {
  primaryName: string
  originalName?: string
  hasCustomAlias: boolean
}

function defaultLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/**
 * Determine strictly whether a displayed Matrix device belongs to the currently authenticated account.
 * UI sections alone are never sufficient for permission decisions.
 */
export function isOwnMatrixDevice(
  device: { userId: string },
  authenticatedUserId: string,
): boolean {
  const viewer = authenticatedUserId.trim()
  const owner = device.userId.trim()
  return Boolean(viewer && owner && viewer === owner)
}

function normalizeIdentityPart(value: string, label: string): string {
  const cleaned = value.trim()
  if (!cleaned) {
    throw new Error(`${label} is required for device preference storage.`)
  }
  return cleaned
}

function readJsonMap<T>(storage: StorageLike | null, key: string): Record<string, T> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(key)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, T>
  } catch {
    return {}
  }
}

function writeJsonMap<T>(storage: StorageLike | null, key: string, value: Record<string, T>): void {
  if (!storage) return
  try {
    if (Object.keys(value).length === 0) {
      storage.removeItem(key)
      return
    }
    storage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore storage quota or private-mode errors safely.
  }
}

export function buildContactDevicePreferenceKey(
  viewerUserId: string,
  contactUserId: string,
  deviceId: string,
): string {
  return JSON.stringify([
    normalizeIdentityPart(viewerUserId, 'Authenticated user ID'),
    normalizeIdentityPart(contactUserId, 'Contact user ID'),
    normalizeIdentityPart(deviceId, 'Device ID'),
  ])
}

function parseContactDevicePreferenceKey(compositeKey: string): [string, string, string] | null {
  try {
    const parsed = JSON.parse(compositeKey)
    if (
      Array.isArray(parsed)
      && parsed.length === 3
      && parsed.every((item) => typeof item === 'string' && item.trim().length > 0)
    ) {
      return [parsed[0], parsed[1], parsed[2]]
    }
  } catch {
    // Ignore malformed key entries.
  }
  return null
}

export function getRemoteDeviceAlias(
  viewerUserId: string,
  contactUserId: string,
  deviceId: string,
  storage: StorageLike | null = defaultLocalStorage(),
): string | null {
  if (!viewerUserId.trim() || !contactUserId.trim() || !deviceId.trim()) return null
  const key = buildContactDevicePreferenceKey(viewerUserId, contactUserId, deviceId)
  const map = readJsonMap<RemoteDeviceAliasRecord>(storage, CONTACT_DEVICE_ALIASES_STORAGE_KEY)
  const entry = map[key]
  return typeof entry?.alias === 'string' && entry.alias.trim() ? entry.alias.trim() : null
}

export function getAliasesForContact(
  viewerUserId: string,
  contactUserId: string,
  storage: StorageLike | null = defaultLocalStorage(),
): Record<string, string> {
  const viewer = viewerUserId.trim()
  const contact = contactUserId.trim()
  if (!viewer || !contact) return {}
  const map = readJsonMap<RemoteDeviceAliasRecord>(storage, CONTACT_DEVICE_ALIASES_STORAGE_KEY)
  const result: Record<string, string> = {}
  for (const [compositeKey, record] of Object.entries(map)) {
    const parts = parseContactDevicePreferenceKey(compositeKey)
    if (!parts || parts[0] !== viewer || parts[1] !== contact) continue
    if (typeof record?.alias === 'string' && record.alias.trim()) {
      result[parts[2]] = record.alias.trim()
    }
  }
  return result
}

export function setRemoteDeviceAlias(
  viewerUserId: string,
  contactUserId: string,
  deviceId: string,
  alias: string,
  storage: StorageLike | null = defaultLocalStorage(),
  now = Date.now(),
): string {
  const viewer = normalizeIdentityPart(viewerUserId, 'Authenticated user ID')
  const contact = normalizeIdentityPart(contactUserId, 'Contact user ID')
  if (viewer === contact) {
    throw new Error('Use server device renaming for your own devices.')
  }
  const normalizedAlias = normalizeDeviceDisplayName(alias)
  const key = buildContactDevicePreferenceKey(viewer, contact, deviceId)
  const map = readJsonMap<RemoteDeviceAliasRecord>(storage, CONTACT_DEVICE_ALIASES_STORAGE_KEY)
  map[key] = { alias: normalizedAlias, updatedAt: now }
  writeJsonMap(storage, CONTACT_DEVICE_ALIASES_STORAGE_KEY, map)
  return normalizedAlias
}

export function restoreRemoteDeviceOriginalName(
  viewerUserId: string,
  contactUserId: string,
  deviceId: string,
  storage: StorageLike | null = defaultLocalStorage(),
): void {
  if (!viewerUserId.trim() || !contactUserId.trim() || !deviceId.trim()) return
  const key = buildContactDevicePreferenceKey(viewerUserId, contactUserId, deviceId)
  const map = readJsonMap<RemoteDeviceAliasRecord>(storage, CONTACT_DEVICE_ALIASES_STORAGE_KEY)
  if (Object.hasOwn(map, key)) {
    delete map[key]
    writeJsonMap(storage, CONTACT_DEVICE_ALIASES_STORAGE_KEY, map)
  }
}

export function hideRemoteDevice(
  viewerUserId: string,
  contactUserId: string,
  deviceId: string,
  options: { originalName?: string } = {},
  storage: StorageLike | null = defaultLocalStorage(),
  now = Date.now(),
): HiddenRemoteDeviceRecord {
  const viewer = normalizeIdentityPart(viewerUserId, 'Authenticated user ID')
  const contact = normalizeIdentityPart(contactUserId, 'Contact user ID')
  if (viewer === contact) {
    throw new Error('Use device revocation to remove one of your own devices.')
  }
  const normalizedDeviceId = normalizeIdentityPart(deviceId, 'Device ID')
  const key = buildContactDevicePreferenceKey(viewer, contact, normalizedDeviceId)
  const map = readJsonMap<HiddenRemoteDeviceRecord>(storage, CONTACT_HIDDEN_DEVICES_STORAGE_KEY)
  const record: HiddenRemoteDeviceRecord = {
    deviceId: normalizedDeviceId,
    ...(options.originalName?.trim() ? { originalName: options.originalName.trim() } : {}),
    hiddenAt: now,
  }
  map[key] = record
  writeJsonMap(storage, CONTACT_HIDDEN_DEVICES_STORAGE_KEY, map)
  return record
}

export function unhideRemoteDevice(
  viewerUserId: string,
  contactUserId: string,
  deviceId: string,
  storage: StorageLike | null = defaultLocalStorage(),
): void {
  if (!viewerUserId.trim() || !contactUserId.trim() || !deviceId.trim()) return
  const key = buildContactDevicePreferenceKey(viewerUserId, contactUserId, deviceId)
  const map = readJsonMap<HiddenRemoteDeviceRecord>(storage, CONTACT_HIDDEN_DEVICES_STORAGE_KEY)
  if (Object.hasOwn(map, key)) {
    delete map[key]
    writeJsonMap(storage, CONTACT_HIDDEN_DEVICES_STORAGE_KEY, map)
  }
}

export function unhideAllRemoteDevices(
  viewerUserId: string,
  contactUserId: string,
  storage: StorageLike | null = defaultLocalStorage(),
): void {
  const viewer = viewerUserId.trim()
  const contact = contactUserId.trim()
  if (!viewer || !contact) return
  const map = readJsonMap<HiddenRemoteDeviceRecord>(storage, CONTACT_HIDDEN_DEVICES_STORAGE_KEY)
  let changed = false
  for (const compositeKey of Object.keys(map)) {
    const parts = parseContactDevicePreferenceKey(compositeKey)
    if (parts && parts[0] === viewer && parts[1] === contact) {
      delete map[compositeKey]
      changed = true
    }
  }
  if (changed) {
    writeJsonMap(storage, CONTACT_HIDDEN_DEVICES_STORAGE_KEY, map)
  }
}

export function getHiddenDevicesForContact(
  viewerUserId: string,
  contactUserId: string,
  storage: StorageLike | null = defaultLocalStorage(),
): HiddenRemoteDeviceRecord[] {
  const viewer = viewerUserId.trim()
  const contact = contactUserId.trim()
  if (!viewer || !contact) return []
  const map = readJsonMap<HiddenRemoteDeviceRecord>(storage, CONTACT_HIDDEN_DEVICES_STORAGE_KEY)
  const items: HiddenRemoteDeviceRecord[] = []
  for (const [compositeKey, record] of Object.entries(map)) {
    const parts = parseContactDevicePreferenceKey(compositeKey)
    if (!parts || parts[0] !== viewer || parts[1] !== contact) continue
    items.push({
      deviceId: parts[2],
      ...(typeof record?.originalName === 'string' && record.originalName.trim()
        ? { originalName: record.originalName.trim() }
        : {}),
      hiddenAt: typeof record?.hiddenAt === 'number' ? record.hiddenAt : 0,
    })
  }
  return items.toSorted((a, b) => a.hiddenAt - b.hiddenAt)
}

export function resolveContactDeviceDisplay(
  device: { displayName?: string; isCurrent?: boolean },
  customAlias?: string | null,
): ResolvedDeviceDisplay {
  const trimmedAlias = customAlias?.trim()
  const serverDisplayName = device.displayName?.trim()
  if (trimmedAlias) {
    return {
      primaryName: trimmedAlias,
      originalName: serverDisplayName || 'Matrix device',
      hasCustomAlias: true,
    }
  }
  return {
    primaryName: serverDisplayName || (device.isCurrent ? 'This device' : 'Matrix device'),
    hasCustomAlias: false,
  }
}
