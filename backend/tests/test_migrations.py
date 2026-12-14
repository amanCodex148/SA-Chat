import importlib.util
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

MIGRATION_0003_PATH = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0003_auth_device_binding.py"


def _load_0003():
    spec = importlib.util.spec_from_file_location("m0003", MIGRATION_0003_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_migration_0003_preserves_existing_rows_non_destructively(tmp_path: Path, monkeypatch):
    db_path = tmp_path / "migration_test.sqlite3"
    engine = sa.create_engine(f"sqlite:///{db_path.as_posix()}")
    migration = _load_0003()

    now = datetime.now(timezone.utc).isoformat()
    expires = (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()

    with engine.begin() as conn:
        # Simulate pre-0003 (0002) baseline tables with existing data.
        conn.execute(sa.text("""
            CREATE TABLE users (
                id VARCHAR(36) PRIMARY KEY,
                email VARCHAR(320) NOT NULL UNIQUE,
                password_hash VARCHAR(255) NOT NULL,
                display_name VARCHAR(80) NOT NULL,
                created_at DATETIME NOT NULL,
                is_active BOOLEAN NOT NULL
            )
        """))
        conn.execute(sa.text("""
            CREATE TABLE devices (
                id VARCHAR(36) PRIMARY KEY,
                user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                label VARCHAR(100) NOT NULL,
                identity_key BLOB NOT NULL,
                signed_prekey BLOB NOT NULL,
                created_at DATETIME NOT NULL,
                revoked BOOLEAN NOT NULL
            )
        """))
        conn.execute(sa.text("""
            CREATE TABLE refresh_sessions (
                jti VARCHAR(36) PRIMARY KEY,
                user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                expires_at DATETIME NOT NULL,
                revoked BOOLEAN NOT NULL
            )
        """))
        conn.execute(sa.text("""
            CREATE TABLE conversations (
                id VARCHAR(36) PRIMARY KEY,
                direct_key VARCHAR(73) NOT NULL UNIQUE,
                created_at DATETIME NOT NULL
            )
        """))

        conn.execute(
            sa.text("INSERT INTO users (id, email, password_hash, display_name, created_at, is_active) VALUES (:id, :email, :pw, :name, :ts, 1)"),
            {"id": "user-1", "email": "legacy@example.com", "pw": "argon2-hash", "name": "Legacy", "ts": now},
        )
        conn.execute(
            sa.text("INSERT INTO refresh_sessions (jti, user_id, expires_at, revoked) VALUES (:jti, :uid, :exp, 0)"),
            {"jti": "legacy-jti-1", "uid": "user-1", "exp": expires},
        )

        ctx = MigrationContext.configure(conn)
        op = Operations(ctx)
        monkeypatch.setattr(migration, "op", op)
        migration.upgrade()

        user_row = conn.execute(sa.text("SELECT token_version, is_discoverable FROM users WHERE id = 'user-1'")).mappings().one()
        assert user_row["token_version"] == 0
        assert bool(user_row["is_discoverable"]) is True

        sess_row = conn.execute(sa.text("SELECT family_id, device_id FROM refresh_sessions WHERE jti = 'legacy-jti-1'")).mappings().one()
        assert sess_row["family_id"] == "legacy-jti-1"
        assert sess_row["device_id"] is None

        inspector = sa.inspect(conn)
        assert "stored_files" in inspector.get_table_names()

        migration.downgrade()
        assert "stored_files" not in sa.inspect(conn).get_table_names()

    engine.dispose()
