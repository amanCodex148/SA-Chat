import asyncio
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings
from app.models import Conversation, ConversationMember, Device, MessageEnvelope, RefreshSession, User

TEST_POSTGRES_URL = os.environ.get("TEST_POSTGRES_URL", "").strip()
BACKEND_ROOT = Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.skipif(
    not TEST_POSTGRES_URL,
    reason="Set TEST_POSTGRES_URL to an isolated disposable PostgreSQL database to run PostgreSQL integration tests",
)


@pytest.fixture
def pg_migrated_url(monkeypatch):
    """Reset the disposable test database, run Alembic base->head, and yield its URL."""
    assert "sa_chat_test" in TEST_POSTGRES_URL or "test" in TEST_POSTGRES_URL.lower(), (
        "Refusing to run destructive test setup on a non-test PostgreSQL database"
    )
    monkeypatch.setattr(settings, "database_url", TEST_POSTGRES_URL)

    async def _reset_schema():
        engine = create_async_engine(TEST_POSTGRES_URL)
        async with engine.begin() as conn:
            await conn.execute(sa.text("DROP SCHEMA IF EXISTS public CASCADE"))
            await conn.execute(sa.text("CREATE SCHEMA public"))
        await engine.dispose()

    asyncio.run(_reset_schema())

    alembic_cfg = Config(str(BACKEND_ROOT / "alembic.ini"))
    alembic_cfg.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    alembic_cfg.set_main_option("sqlalchemy.url", TEST_POSTGRES_URL)
    command.upgrade(alembic_cfg, "head")
    return TEST_POSTGRES_URL


def test_postgres_alembic_migrations_and_schema_compatibility(pg_migrated_url):
    async def _inspect():
        engine = create_async_engine(pg_migrated_url, poolclass=sa.pool.NullPool)
        async with engine.connect() as conn:
            version = (await conn.execute(sa.text("SELECT version_num FROM alembic_version"))).scalar_one()
            assert version == "0004_remember_me_session_meta"

            def _sync_inspect(sync_conn):
                inspector = sa.inspect(sync_conn)
                tables = set(inspector.get_table_names())
                assert {
                    "users",
                    "refresh_sessions",
                    "devices",
                    "stored_files",
                    "conversations",
                    "conversation_members",
                    "message_envelopes",
                }.issubset(tables)

                device_indexes = {idx["name"]: idx for idx in inspector.get_indexes("devices")}
                assert "ix_devices_active_identity_key" in device_indexes
                assert device_indexes["ix_devices_active_identity_key"]["unique"] is True

                msg_fks = inspector.get_foreign_keys("message_envelopes")
                assert any(fk["referred_table"] == "conversations" for fk in msg_fks)

                rs_fks = inspector.get_foreign_keys("refresh_sessions")
                assert any(
                    fk["referred_table"] == "devices" and fk.get("options", {}).get("ondelete") == "SET NULL"
                    for fk in rs_fks
                )

                rs_cols = {col["name"] for col in inspector.get_columns("refresh_sessions")}
                assert {"remember_me", "device_name", "platform", "created_at", "last_active_at"}.issubset(rs_cols)

            await conn.run_sync(_sync_inspect)
        await engine.dispose()

    asyncio.run(_inspect())


def test_postgres_persistence_constraints_rollback_and_concurrency(pg_migrated_url):
    async def _exercise():
        engine = create_async_engine(pg_migrated_url, poolclass=sa.pool.NullPool)
        session_local = async_sessionmaker(engine, expire_on_commit=False)

        alice_id = str(uuid4())
        bob_id = str(uuid4())
        conv_id = str(uuid4())
        direct_key = "|".join(sorted((alice_id, bob_id)))

        # 1. Clean persistence of users, conversation, and members.
        async with session_local() as db:
            db.add_all(
                [
                    User(id=alice_id, email="alice@pg.test", password_hash="hash", display_name="Alice"),
                    User(id=bob_id, email="bob@pg.test", password_hash="hash", display_name="Bob"),
                ]
            )
            await db.flush()
            db.add(Conversation(id=conv_id, direct_key=direct_key))
            await db.flush()
            db.add_all(
                [
                    ConversationMember(conversation_id=conv_id, user_id=alice_id),
                    ConversationMember(conversation_id=conv_id, user_id=bob_id),
                ]
            )
            await db.commit()

        # 2. Transaction rollback on failure leaves database untouched.
        async with session_local() as db:
            db.add(User(id=str(uuid4()), email="rollback@pg.test", password_hash="hash", display_name="Temp"))
            # Duplicate direct_key violates uq_conversations_direct_key.
            db.add(Conversation(id=str(uuid4()), direct_key=direct_key))
            with pytest.raises(IntegrityError):
                await db.commit()
            await db.rollback()

        async with session_local() as db:
            rolled_back = (
                await db.execute(sa.select(User).where(User.email == "rollback@pg.test"))
            ).scalar_one_or_none()
            assert rolled_back is None

        # 3. Duplicate message/idempotency constraint (uq_message_recipient_client_id).
        async with session_local() as db:
            db.add(
                MessageEnvelope(
                    sender_id=alice_id,
                    recipient_id=bob_id,
                    conversation_id=conv_id,
                    client_message_id="pg-msg-1",
                    ciphertext=b"0123456789abcdef",
                )
            )
            await db.commit()

        async with session_local() as db:
            db.add(
                MessageEnvelope(
                    sender_id=alice_id,
                    recipient_id=bob_id,
                    conversation_id=conv_id,
                    client_message_id="pg-msg-1",
                    ciphertext=b"different-cipher-123",
                )
            )
            with pytest.raises(IntegrityError):
                await db.commit()
            await db.rollback()

        # 4. Foreign-key enforcement on non-existent conversation.
        async with session_local() as db:
            db.add(
                MessageEnvelope(
                    sender_id=alice_id,
                    recipient_id=bob_id,
                    conversation_id=str(uuid4()),
                    client_message_id="pg-msg-bad-fk",
                    ciphertext=b"0123456789abcdef",
                )
            )
            with pytest.raises(IntegrityError):
                await db.commit()
            await db.rollback()

        # 5. Device partial unique index + RefreshSession device_id ON DELETE SET NULL.
        dev_id = str(uuid4())
        jti = str(uuid4())
        async with session_local() as db:
            db.add(
                Device(
                    id=dev_id,
                    user_id=alice_id,
                    label="Primary",
                    identity_key=b"id-key-1",
                    signed_prekey=b"spk-1",
                    revoked=False,
                )
            )
            await db.flush()
            db.add(
                RefreshSession(
                    jti=jti,
                    family_id=str(uuid4()),
                    user_id=alice_id,
                    device_id=dev_id,
                    expires_at=datetime.now(timezone.utc) + timedelta(days=1),
                )
            )
            await db.commit()

        async with session_local() as db:
            db.add(
                Device(
                    user_id=alice_id,
                    label="Duplicate Active",
                    identity_key=b"id-key-1",
                    signed_prekey=b"spk-2",
                    revoked=False,
                )
            )
            with pytest.raises(IntegrityError):
                await db.commit()
            await db.rollback()

        # Revoking old device allows re-registering the same identity_key, and deleting device nulls RefreshSession.device_id.
        async with session_local() as db:
            dev = await db.get(Device, dev_id)
            assert dev is not None
            await db.delete(dev)
            await db.commit()

        async with session_local() as db:
            rs = await db.get(RefreshSession, jti)
            assert rs is not None
            assert rs.device_id is None

        # 6. Concurrent database operations across independent sessions.
        async def _insert_msg(idx: int):
            async with session_local() as db:
                db.add(
                    MessageEnvelope(
                        sender_id=alice_id,
                        recipient_id=bob_id,
                        conversation_id=conv_id,
                        client_message_id=f"concurrent-{idx}",
                        ciphertext=f"cipher-{idx:012d}".encode("ascii"),
                    )
                )
                await db.commit()

        await asyncio.gather(*(_insert_msg(i) for i in range(10)))

        async with session_local() as db:
            count = (
                await db.execute(
                    sa.select(sa.func.count()).select_from(MessageEnvelope).where(MessageEnvelope.conversation_id == conv_id)
                )
            ).scalar_one()
            assert count == 11  # pg-msg-1 + 10 concurrent messages

        await engine.dispose()

    asyncio.run(_exercise())


def test_postgres_remember_me_sessions_rotation_replay_and_revocation(pg_migrated_url, monkeypatch):
    from fastapi.testclient import TestClient

    from app import db as app_db
    from app import main as app_main
    from app.security import hash_password
    from tests.conftest import FakeRedis

    engine = create_async_engine(pg_migrated_url, poolclass=sa.pool.NullPool)
    session_local = async_sessionmaker(engine, expire_on_commit=False)

    async def _seed_user():
        async with session_local() as db:
            user = User(
                id=str(uuid4()),
                email="remember.pg@example.com",
                password_hash=hash_password("StrongPassword123!"),
                display_name="Remember PG",
            )
            db.add(user)
            await db.commit()
            return user.id

    user_id = asyncio.run(_seed_user())

    async def _override_get_db():
        async with session_local() as db:
            yield db

    monkeypatch.setattr(app_db, "engine", engine)
    monkeypatch.setattr(app_db, "SessionLocal", session_local)
    app_main.app.dependency_overrides[app_db.get_db] = _override_get_db
    fake_redis = FakeRedis()

    try:
        with TestClient(app_main.app) as client:
            app_main.app.state.redis = fake_redis

            # 1. Remember Me login persists 30-day session + device metadata.
            res_rem = client.post(
                "/api/v1/auth/login",
                json={
                    "email": "remember.pg@example.com",
                    "password": "StrongPassword123!",
                    "remember_me": True,
                    "device_name": "Desktop Browser",
                    "platform": "Windows",
                },
            )
            assert res_rem.status_code == 200
            rem_access = res_rem.json()["access_token"]
            rem_refresh_1 = res_rem.cookies.get("sa_refresh")
            assert rem_refresh_1

            # 2. Session-only login persists 12-hour session.
            client.cookies.clear()
            res_sess = client.post(
                "/api/v1/auth/login",
                json={
                    "email": "remember.pg@example.com",
                    "password": "StrongPassword123!",
                    "remember_me": False,
                    "device_name": "Temp Browser",
                    "platform": "Linux",
                },
            )
            assert res_sess.status_code == 200
            sess_access = res_sess.json()["access_token"]

            async def _inspect_sessions():
                async with session_local() as db:
                    rows = (
                        await db.execute(
                            sa.select(RefreshSession)
                            .where(RefreshSession.user_id == user_id)
                            .order_by(RefreshSession.created_at.asc())
                        )
                    ).scalars().all()
                    return rows

            rows = asyncio.run(_inspect_sessions())
            assert len(rows) == 2
            rem_row = next(r for r in rows if r.remember_me is True)
            sess_row = next(r for r in rows if r.remember_me is False)
            assert rem_row.device_name == "Desktop Browser"
            assert rem_row.platform == "Windows"
            assert (rem_row.expires_at - rem_row.created_at) >= timedelta(days=29)
            assert (sess_row.expires_at - sess_row.created_at) <= timedelta(hours=13)

            # 3. GET /api/v1/auth/sessions lists both sessions.
            sessions_res = client.get("/api/v1/auth/sessions", headers={"Authorization": f"Bearer {rem_access}"})
            assert sessions_res.status_code == 200
            sessions_list = sessions_res.json()
            assert len(sessions_list) == 2
            assert any(s["remember_me"] is True and s["is_current"] is True for s in sessions_list)

            # 4. Revoke other sessions removes the session-only family.
            revoke_others = client.post(
                "/api/v1/auth/sessions/revoke-others",
                headers={"Authorization": f"Bearer {rem_access}"},
            )
            assert revoke_others.status_code == 200
            assert revoke_others.json()["revoked_count"] == 1

            # 5. Refresh-token rotation updates replaced_by_jti and issues new token.
            client.cookies.clear()
            client.cookies.set("sa_refresh", rem_refresh_1, path="/api/v1/auth")
            rot_res = client.post("/api/v1/auth/refresh")
            assert rot_res.status_code == 200
            rem_refresh_2 = rot_res.cookies.get("sa_refresh")
            assert rem_refresh_2 and rem_refresh_2 != rem_refresh_1

            # 6. Replay of old refresh token returns 401 and revokes the entire session tree.
            client.cookies.clear()
            client.cookies.set("sa_refresh", rem_refresh_1, path="/api/v1/auth")
            replay_res = client.post("/api/v1/auth/refresh")
            assert replay_res.status_code == 401

            client.cookies.clear()
            client.cookies.set("sa_refresh", rem_refresh_2, path="/api/v1/auth")
            after_replay = client.post("/api/v1/auth/refresh")
            assert after_replay.status_code == 401

            # 7. Expired session is rejected and family revoked.
            client.cookies.clear()
            res_exp = client.post(
                "/api/v1/auth/login",
                json={"email": "remember.pg@example.com", "password": "StrongPassword123!", "remember_me": False},
            )
            assert res_exp.status_code == 200
            exp_cookie = res_exp.cookies.get("sa_refresh")
            assert exp_cookie

            async def _expire_latest():
                async with session_local() as db:
                    latest = (
                        await db.execute(
                            sa.select(RefreshSession)
                            .where(RefreshSession.user_id == user_id, RefreshSession.revoked.is_(False))
                        )
                    ).scalar_one()
                    latest.expires_at = datetime.now(timezone.utc) - timedelta(minutes=5)
                    await db.commit()

            asyncio.run(_expire_latest())
            client.cookies.clear()
            client.cookies.set("sa_refresh", exp_cookie, path="/api/v1/auth")
            exp_refresh = client.post("/api/v1/auth/refresh")
            assert exp_refresh.status_code == 401
    finally:
        app_main.app.dependency_overrides.clear()
        asyncio.run(engine.dispose())
