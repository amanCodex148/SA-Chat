"""Add remember_me flag and device/activity metadata columns to refresh_sessions."""
from alembic import op
import sqlalchemy as sa

revision = "0004_remember_me_session_meta"
down_revision = "0003_auth_device_binding"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("refresh_sessions", sa.Column("remember_me", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column("refresh_sessions", sa.Column("device_name", sa.String(100), nullable=True))
    op.add_column("refresh_sessions", sa.Column("platform", sa.String(64), nullable=True))
    op.add_column("refresh_sessions", sa.Column("created_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("refresh_sessions", sa.Column("last_active_at", sa.DateTime(timezone=True), nullable=True))
    op.execute(sa.text("UPDATE refresh_sessions SET created_at = CURRENT_TIMESTAMP WHERE created_at IS NULL"))
    op.execute(sa.text("UPDATE refresh_sessions SET last_active_at = CURRENT_TIMESTAMP WHERE last_active_at IS NULL"))
    with op.batch_alter_table("refresh_sessions") as batch_op:
        batch_op.alter_column("created_at", existing_type=sa.DateTime(timezone=True), nullable=False)
        batch_op.alter_column("last_active_at", existing_type=sa.DateTime(timezone=True), nullable=False)


def downgrade() -> None:
    with op.batch_alter_table("refresh_sessions") as batch_op:
        batch_op.drop_column("last_active_at")
        batch_op.drop_column("created_at")
        batch_op.drop_column("platform")
        batch_op.drop_column("device_name")
        batch_op.drop_column("remember_me")
