import type * as sdk from 'matrix-js-sdk'
import { executeWithPasswordUia, type PasswordPrompt } from './matrixUia.ts'

export type ServerDeviceMetadata = {
  deviceId: string
  displayName?: string
  lastSeenIp?: string
  lastSeenTs?: number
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
 * Explicitly rename one of the authenticated user's Matrix devices.
 */
export async function renameMatrixDevice(
  client: Pick<sdk.MatrixClient, 'setDeviceDetails'>,
  deviceId: string,
  displayName: string,
): Promise<string> {
  const targetDeviceId = deviceId.trim()
  if (!targetDeviceId) throw new Error('Choose a valid Matrix device to rename.')
  const normalizedName = normalizeDeviceDisplayName(displayName)
  await client.setDeviceDetails(targetDeviceId, { display_name: normalizedName })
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
): Promise<void> {
  const targetDeviceId = deviceId.trim()
  if (!targetDeviceId) throw new Error('Choose a valid Matrix device to revoke.')
  await executeWithPasswordUia(
    userId,
    (auth) => client.deleteDevice(targetDeviceId, auth ?? undefined),
    requestPassword,
  )
  const crypto = client.getCrypto?.()
  if (crypto) {
    await crypto.getUserDeviceInfo([userId], true).catch(() => undefined)
  }
}
