import asyncio
import os
import sys
import time
from collections import defaultdict
from pathlib import Path

import pytest
import redis.asyncio as aioredis
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

# Ensure tests NEVER load developer .env secrets or touch live Postgres/Redis.
_BOOTSTRAP_DB = Path(__file__).resolve().parent / ".pytest_bootstrap.sqlite3"
os.environ["ENVIRONMENT"] = "test"
os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{_BOOTSTRAP_DB.as_posix()}"
os.environ["REDIS_URL"] = "redis://localhost:6379/15"
os.environ["JWT_SECRET"] = "test-only-jwt-secret-with-more-than-32-chars"
os.environ["MESSAGING_ENABLED"] = "false"

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app import db as app_db  # noqa: E402
from app import main as app_main  # noqa: E402
from app.core.config import settings  # noqa: E402
from app.models import User  # noqa: E402
from app.routes import messages as messages_route  # noqa: E402
from app.security import hash_password  # noqa: E402


class FakePipeline:
    def __init__(self, client: "FakeRedis"):
        self.client = client
        self.ops: list[tuple[str, tuple, dict]] = []

    def __getattr__(self, name: str):
        def _record(*args, **kwargs):
            self.ops.append((name, args, kwargs))
            return self
        return _record

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def execute(self):
        self.client._check_available()
        results = []
        for name, args, kwargs in self.ops:
            fn = getattr(self.client, name)
            results.append(await fn(*args, **kwargs))
        self.ops.clear()
        return results


class FakePubSub:
    def __init__(self, client: "FakeRedis"):
        self.client = client
        self.channels: set[str] = set()
        self.queue: asyncio.Queue[dict] = asyncio.Queue()
        self.closed = False

    async def subscribe(self, *channels: str):
        self.client._check_available()
        for channel in channels:
            self.channels.add(channel)
            self.client.subscribers[channel].add(self)

    async def unsubscribe(self, *channels: str):
        for channel in channels:
            self.channels.discard(channel)
            self.client.subscribers[channel].discard(self)

    async def aclose(self):
        self.closed = True
        for channel in list(self.channels):
            self.client.subscribers[channel].discard(self)
        self.channels.clear()

    async def listen(self):
        while not self.closed:
            event = await self.queue.get()
            if self.closed:
                break
            yield event


class FakeRedis:
    def __init__(self):
        self.store: dict[str, tuple[str, float | None]] = {}
        self.subscribers: dict[str, set[FakePubSub]] = defaultdict(set)
        self.unavailable = False
        self.closed = False

    def _check_available(self):
        if self.unavailable:
            raise RedisConnectionError("Simulated Redis outage")

    def _purge_expired(self, key: str):
        entry = self.store.get(key)
        if entry and entry[1] is not None and time.monotonic() >= entry[1]:
            del self.store[key]

    async def ping(self):
        self._check_available()
        return True

    async def get(self, key: str):
        self._check_available()
        self._purge_expired(key)
        entry = self.store.get(key)
        return entry[0] if entry else None

    async def set(self, key: str, value: str, ex: int | None = None, nx: bool = False):
        self._check_available()
        self._purge_expired(key)
        if nx and key in self.store:
            return False
        deadline = time.monotonic() + ex if ex is not None else None
        self.store[key] = (str(value), deadline)
        return True

    async def setex(self, key: str, seconds: int, value: str):
        return await self.set(key, value, ex=seconds)

    async def getdel(self, key: str):
        self._check_available()
        self._purge_expired(key)
        entry = self.store.pop(key, None)
        return entry[0] if entry else None

    async def delete(self, *keys: str):
        self._check_available()
        removed = 0
        for key in keys:
            if key in self.store:
                del self.store[key]
                removed += 1
        return removed

    async def exists(self, *keys: str):
        self._check_available()
        count = 0
        for key in keys:
            self._purge_expired(key)
            if key in self.store:
                count += 1
        return count

    async def incr(self, key: str):
        self._check_available()
        self._purge_expired(key)
        current, deadline = self.store.get(key, ("0", None))
        nxt = int(current) + 1
        self.store[key] = (str(nxt), deadline)
        return nxt

    async def expire(self, key: str, seconds: int, nx: bool = False):
        self._check_available()
        self._purge_expired(key)
        if key not in self.store:
            return False
        val, deadline = self.store[key]
        if nx and deadline is not None:
            return False
        self.store[key] = (val, time.monotonic() + seconds)
        return True

    async def ttl(self, key: str):
        self._check_available()
        self._purge_expired(key)
        if key not in self.store:
            return -2
        _, deadline = self.store[key]
        if deadline is None:
            return -1
        return max(1, int(round(deadline - time.monotonic())))

    def pipeline(self, transaction: bool = True):
        return FakePipeline(self)

    def pubsub(self):
        return FakePubSub(self)

    async def publish(self, channel: str, data: str):
        self._check_available()
        subs = list(self.subscribers.get(channel, ()))
        for sub in subs:
            await sub.queue.put({"type": "message", "channel": channel, "data": data})
        return len(subs)

    async def aclose(self):
        self.closed = True


@pytest.fixture
def fake_redis():
    return FakeRedis()


@pytest.fixture
def test_env(tmp_path: Path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "isolated_test.sqlite3"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)
    test_engine = create_async_engine(f"sqlite+aiosqlite:///{db_file.as_posix()}", future=True)
    test_session_local = async_sessionmaker(test_engine, expire_on_commit=False)

    async def _init_schema():
        async with test_engine.begin() as conn:
            await conn.run_sync(app_db.Base.metadata.create_all)

    asyncio.run(_init_schema())

    async def _override_get_db():
        async with test_session_local() as session:
            yield session

    monkeypatch.setattr(app_db, "engine", test_engine)
    monkeypatch.setattr(app_db, "SessionLocal", test_session_local)
    monkeypatch.setattr(messages_route, "SessionLocal", test_session_local)
    monkeypatch.setattr(aioredis, "from_url", lambda *args, **kwargs: fake_redis)
    monkeypatch.setattr(app_main.redis, "from_url", lambda *args, **kwargs: fake_redis)
    monkeypatch.setattr(settings, "upload_dir", str(upload_dir))
    app_main.app.dependency_overrides[app_db.get_db] = _override_get_db
    app_main.app.state.redis = fake_redis

    with TestClient(app_main.app) as client:
        yield {
            "client": client,
            "redis": fake_redis,
            "session_local": test_session_local,
            "engine": test_engine,
            "upload_dir": upload_dir,
            "db_file": db_file,
        }

    app_main.app.dependency_overrides.clear()
    asyncio.run(test_engine.dispose())
    if _BOOTSTRAP_DB.exists():
        _BOOTSTRAP_DB.unlink(missing_ok=True)


def generate_ed25519_keypair():
    private_key = Ed25519PrivateKey.generate()
    public_bytes = private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    return private_key, public_bytes


def seed_user(
    test_env,
    *,
    email: str,
    password: str = "StrongPassword123!",
    display_name: str = "Test User",
    is_active: bool = True,
    is_discoverable: bool = True,
) -> User:
    async def _insert():
        async with test_env["session_local"]() as db:
            user = User(
                email=email.strip().lower(),
                password_hash=hash_password(password),
                display_name=display_name,
                is_active=is_active,
                is_discoverable=is_discoverable,
            )
            db.add(user)
            await db.commit()
            await db.refresh(user)
            return user

    return asyncio.run(_insert())
