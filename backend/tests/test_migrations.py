import importlib.util
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

MIGRATION_0003_PATH = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0003_auth_device_binding.py"
MIGRATION_0004_PATH = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0004_remember_me_session_meta.py"


def _load_migration(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_migration_0003_preserves_existing_rows_non_destructively(tmp_path: Path, monkeypatch):
    db_path = tmp_path / "migration_test.sqlite3"
    engine = sa.create_engine(f"sqlite:///{db_path.as_posix()}")
    migration = _load_migration(MIGRATION_0003_PATH, "m0003")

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


def test_migration_0004_preserves_existing_refresh_sessions(tmp_path: Path, monkeypatch):
    db_path = tmp_path / "migration_0004_test.sqlite3"
    engine = sa.create_engine(f"sqlite:///{db_path.as_posix()}")
    migration_0004 = _load_migration(MIGRATION_0004_PATH, "m0004")
    expires = (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()

    with engine.begin() as conn:
        conn.execute(sa.text("""
            CREATE TABLE refresh_sessions (
                jti VARCHAR(36) PRIMARY KEY,
                family_id VARCHAR(36) NOT NULL,
                user_id VARCHAR(36) NOT NULL,
                device_id VARCHAR(36),
                expires_at DATETIME NOT NULL,
                revoked BOOLEAN NOT NULL,
                replaced_by_jti VARCHAR(36),
                revoked_at DATETIME
            )
        """))
        conn.execute(
            sa.text("INSERT INTO refresh_sessions (jti, family_id, user_id, expires_at, revoked) VALUES ('j1', 'f1', 'u1', :exp, 0)"),
            {"exp": expires},
        )

        ctx = MigrationContext.configure(conn)
        op = Operations(ctx)
        monkeypatch.setattr(migration_0004, "op", op)
        migration_0004.upgrade()

        row = conn.execute(
            sa.text("SELECT remember_me, device_name, platform, created_at, last_active_at FROM refresh_sessions WHERE jti = 'j1'")
        ).mappings().one()
        assert bool(row["remember_me"]) is False
        assert row["device_name"] is None
        assert row["platform"] is None
        assert row["created_at"] is not None
        assert row["last_active_at"] is not None

        migration_0004.downgrade()
        col_names = {col["name"] for col in sa.inspect(conn).get_columns("refresh_sessions")}
        assert "remember_me" not in col_names
        assert "last_active_at" not in col_names

    engine.dispose()
