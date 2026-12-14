import { Check, Inbox, LockKeyhole, ShieldAlert, Trash2, X } from 'lucide-react'
import type { InvitationListItem } from '../matrixInvitations.ts'

function initials(name: string) {
  const cleaned = name.replace(/^@/, '').split(':')[0] || '?'
  return cleaned.slice(0, 2).toUpperCase()
}

export type InvitationsViewProps = {
  items: InvitationListItem[]
  busyRoomId: string | null
  errorMessage: string
  onAccept: (roomId: string) => void
  onReject: (roomId: string) => void
  onDelete: (item: InvitationListItem) => void
}

export function InvitationsView({
  items,
  busyRoomId,
  errorMessage,
  onAccept,
  onReject,
  onDelete,
}: InvitationsViewProps) {
  return (
    <section className="invitations-view" aria-label="Invitations">
      <div className="invitations-header">
        <div>
          <h2>Invitations</h2>
          <p>Review incoming encrypted room invitations before joining.</p>
        </div>
      </div>

      {errorMessage && (
        <div className="auth-error invitations-error" role="alert">
          {errorMessage}
        </div>
      )}

      {items.length === 0 ? (
        <div className="empty-chat invitations-empty">
          <div className="empty-chat-icon">
            <Inbox size={22} />
          </div>
          <h2>No pending invitations</h2>
          <p>Incoming Matrix chat invitations will appear here instead of your active chat list.</p>
        </div>
      ) : (
        <div className="invitations-list">
          {items.map((item) => {
            const isBusy = busyRoomId === item.roomId
            const isPending = item.status === 'pending'
            return (
              <article key={`${item.status}-${item.roomId}`} className={`invitation-card ${isPending ? 'is-pending' : 'is-rejected'}`}>
                <div className="invitation-card-main">
                  <div className="avatar">{initials(item.senderName)}</div>
                  <div className="invitation-card-copy">
                    <div className="invitation-card-title-row">
                      <strong>{item.senderName}</strong>
                      <span className={`invitation-status-pill ${isPending ? 'pending' : 'rejected'}`}>
                        {isPending ? 'Pending invitation' : 'Declined'}
                      </span>
                    </div>
                    <small className="invitation-matrix-id">{item.senderUserId}</small>
                    {item.roomName && <div className="invitation-room-name">Room: {item.roomName}</div>}
                    <div className="invitation-meta-row">
                      {item.isEncrypted ? (
                        <span className="invitation-security-tag">
                          <LockKeyhole size={12} /> End-to-end encrypted
                        </span>
                      ) : (
                        <span className="invitation-security-tag warning">
                          <ShieldAlert size={12} /> Unencrypted room
                        </span>
                      )}
                      {isPending && item.invitedAt && (
                        <time>{new Date(item.invitedAt).toLocaleString()}</time>
                      )}
                      {!isPending && (
                        <time>Declined {new Date(item.dismissedAt).toLocaleString()}</time>
                      )}
                    </div>
                  </div>
                </div>

                <div className="invitation-card-actions">
                  {isPending ? (
                    <>
                      <button
                        type="button"
                        className="auth-submit invitation-accept-btn"
                        disabled={Boolean(busyRoomId)}
                        onClick={() => onAccept(item.roomId)}
                      >
                        <Check size={14} /> {isBusy ? 'Joining…' : 'Accept'}
                      </button>
                      <button
                        type="button"
                        className="chat-header-action invitation-reject-btn"
                        disabled={Boolean(busyRoomId)}
                        onClick={() => onReject(item.roomId)}
                      >
                        <X size={14} /> {isBusy ? 'Declining…' : 'Reject'}
                      </button>
                      <button
                        type="button"
                        className="chat-header-action chat-delete-action invitation-delete-btn"
                        disabled={Boolean(busyRoomId)}
                        title="Decline and delete invitation"
                        aria-label={`Delete invitation from ${item.senderName}`}
                        onClick={() => onDelete(item)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="chat-header-action chat-delete-action invitation-delete-btn"
                      disabled={Boolean(busyRoomId)}
                      onClick={() => onDelete(item)}
                    >
                      <Trash2 size={14} /> Delete
                    </button>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
