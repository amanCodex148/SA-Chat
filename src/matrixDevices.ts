import type * as sdk from 'matrix-js-sdk'
import { executeWithPasswordUia, type PasswordPrompt } from './matrixUia.ts'

export type ServerDeviceMetadata = {
  deviceId: string
  displayName?: string
  lastSeenIp?: string
  lastSeenTs?: number
}

/**
 * Derive a concise platform/client label from available server metadata (`displayName`) and current-device flag
 * without fabricating unrecorded OS details.
 */
export function inferDevicePlatformLabel(displayName?: string, isCurrent?: boolean): string {
  const raw = (displayName ?? '').trim()
  if (/iphone|ios/i.test(raw)) return 'iOS Mobile'
  if (/android/i.test(raw)) return 'Android Mobile'
  if (/mobile|phone/i.test(raw)) return 'Mobile Browser'
  if (/sa chat web/i.test(raw)) return isCurrent ? 'Current Web Session' : 'SA Chat Web'
  if (/desktop|mac|windows|linux/i.test(raw)) return 'Desktop Web'
  return isCurrent ? 'This Web Browser' : 'Matrix Client'
}

const MAX_DEVICE_DISPLAY_NAME_LENGTH = 128

/**
 * Normalize and validate a user-entered Matrix device display name.
 */
export function normalizeDeviceDisplayName(displayName: string): string {
  const normalized = displayName.trim()
  if (!normalized) {
    throw new Error('Enter a non-empty device name.')
  }
  if (normalized.length > MAX_DEVICE_DISPLAY_NAME_LENGTH) {
    throw new Error(`Device names must be at most ${MAX_DEVICE_DISPLAY_NAME_LENGTH} characters.`)
  }
  return normalized
}

/**
 * Fetch device metadata (`display_name`, `last_seen_ip`, `last_seen_ts`) from the homeserver.
 */
export async function fetchMatrixDevicesMetadata(client: Pick<sdk.MatrixClient, 'getDevices'>): Promise<Map<string, ServerDeviceMetadata>> {
  const response = await client.getDevices()
  const result = new Map<string, ServerDeviceMetadata>()
  for (const device of response.devices ?? []) {
    if (!device?.device_id) continue
    result.set(device.device_id, {
      deviceId: device.device_id,
      displayName: device.display_name,
      lastSeenIp: device.last_seen_ip,
      lastSeenTs: typeof device.last_seen_ts === 'number' ? device.last_seen_ts : undefined,
    })
  }
  return result
}

/**
 * Assert that a server-mutating device operation targets only a device owned by the authenticated user.
 */
export function assertOwnDeviceActionAllowed(
  targetUserId: string,
  authenticatedUserId: string,
  actionLabel = 'manage',
): void {
  const viewer = authenticatedUserId.trim()
  const owner = targetUserId.trim()
  if (!viewer || !owner || viewer !== owner) {
    throw new Error(`Cannot ${actionLabel} another user’s Matrix device on the homeserver.`)
  }
}

/**
 * Guard against accidental revocation of the currently active device session unless explicitly allowed.
 */
export function guardCurrentDeviceRevocation(
  targetDeviceId: string,
  currentDeviceId: string,
  allowCurrentDevice: boolean,
): void {
  if (!allowCurrentDevice && currentDeviceId && targetDeviceId.trim() === currentDeviceId) {
    throw new Error('The current active device is protected from accidental self-revocation. Use Sign out or confirm current-session revocation explicitly.')
  }
}

/**
 * Explicitly rename one of the authenticated user's Matrix devices, handling Matrix UIA
 * password challenges if the homeserver requires interactive authentication.
 */
export async function renameMatrixDevice(
  client: Pick<sdk.MatrixClient, 'setDeviceDetails'>,
  deviceId: string,
  displayName: string,
  options: {
    targetUserId?: string
    authenticatedUserId?: string
    requestPassword?: PasswordPrompt
  } = {},
): Promise<string> {
  if (options.targetUserId !== undefined || options.authenticatedUserId !== undefined) {
    assertOwnDeviceActionAllowed(
      options.targetUserId ?? '',
      options.authenticatedUserId ?? '',
      'rename',
    )
  }
  const targetDeviceId = deviceId.trim()
  if (!targetDeviceId) throw new Error('Choose a valid Matrix device to rename.')
  const normalizedName = normalizeDeviceDisplayName(displayName)
  const submitRename = async (auth: sdk.AuthDict | null) => {
    const body = (auth ? { display_name: normalizedName, auth } : { display_name: normalizedName }) as { display_name: string }
    await client.setDeviceDetails(targetDeviceId, body)
  }
  if (options.requestPassword && options.authenticatedUserId) {
    await executeWithPasswordUia(
      options.authenticatedUserId,
      submitRename,
      options.requestPassword,
      { cancelledMessage: 'Device rename was cancelled during homeserver authentication.' },
    )
  } else {
    await submitRename(null)
  }
  return normalizedName
}

/**
 * Explicitly revoke (delete) a Matrix device on the homeserver using Matrix UIA password confirmation.
 */
export async function revokeMatrixDevice(
  client: Pick<sdk.MatrixClient, 'deleteDevice' | 'getCrypto'>,
  userId: string,
  deviceId: string,
  requestPassword: PasswordPrompt,
  options: {
    targetUserId?: string
    currentDeviceId?: string
    allowCurrentDevice?: boolean
  } = {},
): Promise<void> {
  if (options.targetUserId !== undefined) {
    assertOwnDeviceActionAllowed(options.targetUserId, userId, 'revoke')
  }
  const targetDeviceId = deviceId.trim()
  if (!targetDeviceId) throw new Error('Choose a valid Matrix device to revoke.')
  guardCurrentDeviceRevocation(
    targetDeviceId,
    options.currentDeviceId ?? '',
    options.allowCurrentDevice === true,
  )
  try {
    await executeWithPasswordUia(
      userId,
      (auth) => client.deleteDevice(targetDeviceId, auth ?? undefined),
      requestPassword,
    )
  } catch (error) {
    const candidate = error as { errcode?: unknown; httpStatus?: unknown; data?: { errcode?: unknown } }
    const errcode = candidate?.errcode ?? candidate?.data?.errcode
    const alreadyRemoved = errcode === 'M_NOT_FOUND' || candidate?.httpStatus === 404
    if (!alreadyRemoved) throw error
  }
  const crypto = client.getCrypto?.()
  if (crypto) {
    await crypto.getUserDeviceInfo([userId], true).catch(() => undefined)
  }
}

/**
 * Explicitly revoke all other Matrix devices for the authenticated user using a single Matrix UIA
 * password prompt, strictly excluding `currentDeviceId` so the active device can never revoke itself.
 */
export async function revokeOtherMatrixDevices(
  client: Pick<sdk.MatrixClient, 'deleteMultipleDevices' | 'getCrypto'>,
  userId: string,
  currentDeviceId: string,
  otherDeviceIds: string[],
  requestPassword: PasswordPrompt,
): Promise<string[]> {
  const normalizedCurrentDeviceId = currentDeviceId.trim()
  if (!normalizedCurrentDeviceId) {
    throw new Error('Current device ID is required before revoking other devices.')
  }
  const targetIds = [...new Set(
    otherDeviceIds
      .map((id) => id.trim())
      .filter((id) => Boolean(id) && id !== normalizedCurrentDeviceId),
  )]
  if (!targetIds.length) return []
  await executeWithPasswordUia(
    userId,
    (auth) => client.deleteMultipleDevices(targetIds, auth ?? undefined),
    requestPassword,
  )
  const crypto = client.getCrypto?.()
  if (crypto) {
    await crypto.getUserDeviceInfo([userId], true).catch(() => undefined)
  }
  return targetIds
}
