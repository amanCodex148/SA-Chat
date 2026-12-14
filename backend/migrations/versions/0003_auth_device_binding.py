"""Add session family/device binding, token versioning, privacy flag, and stored file tracking."""
from alembic import op
import sqlalchemy as sa

revision = "0003_auth_device_binding"
down_revision = "0002_real_conversations"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("users", sa.Column("token_version", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("users", sa.Column("is_discoverable", sa.Boolean(), nullable=False, server_default=sa.true()))

    op.add_column("refresh_sessions", sa.Column("family_id", sa.String(36), nullable=True))
    op.execute(sa.text("UPDATE refresh_sessions SET family_id = jti WHERE family_id IS NULL"))
    op.add_column("refresh_sessions", sa.Column("device_id", sa.String(36), nullable=True))
    op.add_column("refresh_sessions", sa.Column("replaced_by_jti", sa.String(36), nullable=True))
    op.add_column("refresh_sessions", sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True))
    with op.batch_alter_table("refresh_sessions") as batch_op:
        batch_op.alter_column("family_id", existing_type=sa.String(36), nullable=False)
        batch_op.create_index("ix_refresh_sessions_family_id", ["family_id"])
        batch_op.create_index("ix_refresh_sessions_device_id", ["device_id"])
        batch_op.create_foreign_key(
            "fk_refresh_sessions_device_id",
            "devices",
            ["device_id"],
            ["id"],
            ondelete="SET NULL",
        )

    op.add_column("devices", sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True))
    op.create_index(
        "ix_devices_active_identity_key",
        "devices",
        ["user_id", "identity_key"],
        unique=True,
        sqlite_where=sa.text("revoked = 0"),
        postgresql_where=sa.text("revoked IS FALSE"),
    )

    op.create_table(
        "stored_files",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("owner_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("conversation_id", sa.String(36), sa.ForeignKey("conversations.id", ondelete="SET NULL"), nullable=True),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("sha256_hex", sa.String(64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_stored_files_owner_id", "stored_files", ["owner_id"])
    op.create_index("ix_stored_files_conversation_id", "stored_files", ["conversation_id"])


def downgrade() -> None:
    op.drop_index("ix_stored_files_conversation_id", table_name="stored_files")
    op.drop_index("ix_stored_files_owner_id", table_name="stored_files")
    op.drop_table("stored_files")

    op.drop_index("ix_devices_active_identity_key", table_name="devices")
    op.drop_column("devices", "revoked_at")

    with op.batch_alter_table("refresh_sessions") as batch_op:
        batch_op.drop_constraint("fk_refresh_sessions_device_id", type_="foreignkey")
        batch_op.drop_index("ix_refresh_sessions_device_id")
        batch_op.drop_index("ix_refresh_sessions_family_id")
        batch_op.drop_column("revoked_at")
        batch_op.drop_column("replaced_by_jti")
        batch_op.drop_column("device_id")
        batch_op.drop_column("family_id")

    op.drop_column("users", "is_discoverable")
    op.drop_column("users", "token_version")
