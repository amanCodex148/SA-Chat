import type * as sdk from 'matrix-js-sdk'

export type PendingInvitation = {
  roomId: string
  senderUserId: string
  senderName: string
  roomName: string | null
  isEncrypted: boolean
  invitedAt: number | null
  status: 'pending'
}

export type DismissedInvitation = {
  roomId: string
  senderUserId: string
  senderName: string
  roomName: string | null
  isEncrypted: boolean
  dismissedAt: number
  status: 'rejected'
}

export type InvitationListItem = PendingInvitation | DismissedInvitation

function normalizeRoomName(room: sdk.Room, ownUserId: string, senderName: string, senderUserId: string): string | null {
  const raw = typeof room.name === 'string' ? room.name.trim() : ''
  if (!raw || raw === 'Empty Room') return null
  if (raw === ownUserId || raw === senderName || raw === senderUserId) return null
  return raw
}

/**
 * Derive deduplicated pending invitations strictly from the current Matrix account's `invite` rooms.
 */
export function derivePendingInvitations(rooms: sdk.Room[], ownUserId: string): PendingInvitation[] {
  const seen = new Set<string>()
  const result: PendingInvitation[] = []

  for (const room of rooms) {
    if (seen.has(room.roomId)) continue
    if (room.getMyMembership() !== 'invite') continue
    seen.add(room.roomId)

    const ownMember = typeof room.getMember === 'function' ? room.getMember(ownUserId) : null
    const inviteEventSender = ownMember?.events?.member?.getSender?.()
    const members = typeof room.getMembers === 'function' ? room.getMembers() : room.getJoinedMembers()
    const peerMember =
      (inviteEventSender ? members.find((item) => item.userId === inviteEventSender) : undefined) ??
      members.find((item) => item.userId !== ownUserId && item.membership === 'join') ??
      members.find((item) => item.userId !== ownUserId)

    const senderUserId = inviteEventSender || peerMember?.userId || 'Unknown sender'
    const senderName = peerMember?.name || senderUserId
    const inviteTs = ownMember?.events?.member?.getTs?.()
    const fallbackTs = typeof room.getLastActiveTimestamp === 'function' ? room.getLastActiveTimestamp() : 0
    const invitedAt = typeof inviteTs === 'number' && inviteTs > 0
      ? inviteTs
      : fallbackTs > 0
        ? fallbackTs
        : null

    result.push({
      roomId: room.roomId,
      senderUserId,
      senderName,
      roomName: normalizeRoomName(room, ownUserId, senderName, senderUserId),
      isEncrypted: typeof room.hasEncryptionStateEvent === 'function' ? room.hasEncryptionStateEvent() : false,
      invitedAt,
      status: 'pending',
    })
  }

  result.sort((a, b) => (b.invitedAt ?? 0) - (a.invitedAt ?? 0))
  return result
}

export async function acceptMatrixInvitation(client: sdk.MatrixClient, room: sdk.Room): Promise<void> {
  await client.joinRoom(room.roomId)
}

export async function rejectMatrixInvitation(client: sdk.MatrixClient, room: sdk.Room): Promise<void> {
  if (room.getMyMembership() === 'invite' || room.getMyMembership() === 'join') {
    await client.leave(room.roomId)
  }
}

const inFlightRoomRemovals = new Map<string, Promise<void>>()

function isConversationMessageEvent(event: sdk.MatrixEvent): boolean {
  if (typeof event.isRedacted === 'function' && event.isRedacted()) return false
  if ((event as { status?: string | null }).status === 'cancelled') return false
  if (typeof event.isState === 'function' && event.isState()) return false
  const eventType = typeof event.getType === 'function' ? event.getType() : ''
  const wireType = typeof event.getWireType === 'function' ? event.getWireType() : eventType
  return (
    eventType === 'm.room.message' ||
    eventType === 'm.room.encrypted' ||
    wireType === 'm.room.encrypted'
  )
}

/**
 * Return true when the room contains any non-redacted conversation message
 * (decrypted or encrypted text/media) or non-cancelled pending message.
 * Room creation, membership, and encryption state events are never treated as messages.
 */
export function hasRoomConversationHistory(room: sdk.Room | null | undefined): boolean {
  if (!room) return false
  const timelineEvents = typeof room.getLiveTimeline === 'function'
    ? room.getLiveTimeline().getEvents()
    : []
  if (timelineEvents.some((event) => isConversationMessageEvent(event))) {
    return true
  }
  const pendingEvents = typeof room.getPendingEvents === 'function' ? room.getPendingEvents() : []
  return pendingEvents.some((event) => {
    const status = (event as { status?: string | null }).status
    if (status === 'cancelled') return false
    return isConversationMessageEvent(event)
  })
}

/**
 * Determine whether a room is an empty room eligible for "Remove from chats":
 * belongs to the active user (when known), has `join` or `leave` membership,
 * and contains no user-visible or encrypted message history.
 */
export function isEmptyRoomEligibleForRemoval(
  room: sdk.Room | null | undefined,
  expectedUserId?: string,
): boolean {
  if (!room) return false
  const roomOwner = (room as { myUserId?: string }).myUserId
  if (expectedUserId && roomOwner && roomOwner !== expectedUserId) return false
  const membership = typeof room.getMyMembership === 'function' ? room.getMyMembership() : undefined
  if (membership !== 'join' && membership !== 'leave') return false
  return !hasRoomConversationHistory(room)
}

async function leaveIfNeededAndForget(
  client: sdk.MatrixClient,
  room: sdk.Room | null | undefined,
  roomId: string,
): Promise<void> {
  const membership = room?.getMyMembership?.()
  if (membership === 'invite' || membership === 'join') {
    await client.leave(roomId)
  }
  await client.forget(roomId)
}

/**
 * Permanently delete an invitation from the UI only after confirming server-side decline/forget.
 * Never hides a still-pending invitation if the server leave fails.
 */
export async function deleteMatrixInvitation(
  client: sdk.MatrixClient,
  room: sdk.Room | null | undefined,
  roomId: string,
): Promise<void> {
  await leaveIfNeededAndForget(client, room, roomId)
}

/**
 * Leave (if currently joined) and forget an empty Matrix room for the current authenticated account.
 * Protects rooms with message history and deduplicates concurrent removal calls per user+room.
 */
export async function removeEmptyMatrixRoom(
  client: sdk.MatrixClient,
  room: sdk.Room | null | undefined,
  roomId: string,
  expectedUserId?: string,
): Promise<void> {
  const activeUserId = typeof client.getUserId === 'function' ? client.getUserId() : undefined
  if (!activeUserId) {
    throw new Error('Matrix session is not authenticated.')
  }
  if (expectedUserId && activeUserId !== expectedUserId) {
    throw new Error('Room does not belong to the active Matrix account.')
  }

  const targetRoom = room ?? (typeof client.getRoom === 'function' ? client.getRoom(roomId) : null)
  if (!targetRoom || targetRoom.roomId !== roomId) {
    throw new Error('Room could not be found in the active Matrix session.')
  }
  const roomOwner = (targetRoom as { myUserId?: string }).myUserId
  if (roomOwner && roomOwner !== activeUserId) {
    throw new Error('Room belongs to a different Matrix account.')
  }

  const membership = typeof targetRoom.getMyMembership === 'function' ? targetRoom.getMyMembership() : undefined
  if (membership !== 'join' && membership !== 'leave') {
    throw new Error('This room cannot be removed from chats in its current membership state.')
  }
  if (hasRoomConversationHistory(targetRoom)) {
    throw new Error('Rooms containing message history cannot be removed using empty-room removal.')
  }

  const lockKey = `${activeUserId}:${roomId}`
  const existing = inFlightRoomRemovals.get(lockKey)
  if (existing) {
    return existing
  }

  const task = leaveIfNeededAndForget(client, targetRoom, roomId).finally(() => {
    inFlightRoomRemovals.delete(lockKey)
  })
  inFlightRoomRemovals.set(lockKey, task)
  return task
}
