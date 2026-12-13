"""Add direct conversations and scope message envelopes to a conversation."""
from datetime import datetime, timezone
from uuid import uuid4

from alembic import op
import sqlalchemy as sa

revision = "0002_real_conversations"
down_revision = "0001_initial"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "conversations",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("direct_key", sa.String(73), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("direct_key", name="uq_conversations_direct_key"),
    )
    op.create_table(
        "conversation_members",
        sa.Column("conversation_id", sa.String(36), sa.ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("joined_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_conversation_members_user_id", "conversation_members", ["user_id"])
    op.add_column("message_envelopes", sa.Column("conversation_id", sa.String(36), nullable=True))

    connection = op.get_bind()
    existing = connection.execute(sa.text("SELECT id, sender_id, recipient_id FROM message_envelopes ORDER BY created_at")).mappings().all()
    by_pair: dict[str, tuple[str, str, str]] = {}
    for message in existing:
        left, right = sorted((message["sender_id"], message["recipient_id"]))
        direct_key = f"{left}|{right}"
        if direct_key not in by_pair:
            by_pair[direct_key] = (str(uuid4()), left, right)
    created_at = datetime.now(timezone.utc)
    for direct_key, (conversation_id, left, right) in by_pair.items():
        connection.execute(sa.text("INSERT INTO conversations (id, direct_key, created_at) VALUES (:id, :key, :created)"), {"id": conversation_id, "key": direct_key, "created": created_at})
        connection.execute(sa.text("INSERT INTO conversation_members (conversation_id, user_id, joined_at) VALUES (:conversation, :user, :joined)"), {"conversation": conversation_id, "user": left, "joined": created_at})
        connection.execute(sa.text("INSERT INTO conversation_members (conversation_id, user_id, joined_at) VALUES (:conversation, :user, :joined)"), {"conversation": conversation_id, "user": right, "joined": created_at})
    conversation_ids = {key: value[0] for key, value in by_pair.items()}
    for message in existing:
        left, right = sorted((message["sender_id"], message["recipient_id"]))
        conversation_id = conversation_ids[f"{left}|{right}"]
        connection.execute(sa.text("UPDATE message_envelopes SET conversation_id = :conversation WHERE id = :id"), {"conversation": conversation_id, "id": message["id"]})

    op.alter_column("message_envelopes", "conversation_id", nullable=False)
    op.create_foreign_key("fk_message_envelopes_conversation_id", "message_envelopes", "conversations", ["conversation_id"], ["id"], ondelete="CASCADE")
    op.create_index("ix_message_envelopes_conversation_id", "message_envelopes", ["conversation_id"])


def downgrade() -> None:
    op.drop_index("ix_message_envelopes_conversation_id", table_name="message_envelopes")
    op.drop_constraint("fk_message_envelopes_conversation_id", "message_envelopes", type_="foreignkey")
    op.drop_column("message_envelopes", "conversation_id")
    op.drop_index("ix_conversation_members_user_id", table_name="conversation_members")
    op.drop_table("conversation_members")
    op.drop_table("conversations")
