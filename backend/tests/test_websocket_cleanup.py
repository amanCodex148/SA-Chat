import asyncio
import base64
import logging

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError
from starlette.websockets import WebSocketDisconnect

from app.core.config import settings
from tests.conftest import FakePubSub, FakeRedis, seed_user


def _login_token(client, email: str) -> str:
    client.cookies.clear()
    res = client.post("/api/v1/auth/login", json={"email": email, "password": "StrongPassword123!"})
    assert res.status_code == 200
    return res.json()["access_token"]


def test_websocket_cleanup_runs_aclose_when_unsubscribe_raises_redis_error(test_env):
    seed_user(test_env, email="alice@example.com")
    client = test_env["client"]
    token = _login_token(client, "alice@example.com")

    created_pubsubs = []

    class UnsubscribeFailPubSub(FakePubSub):
        async def unsubscribe(self, *channels: str):
            raise RedisConnectionError("unsubscribe failed")

    class CustomRedis(FakeRedis):
        def pubsub(self):
            ps = UnsubscribeFailPubSub(self)
            created_pubsubs.append(ps)
            return ps

    client.app.state.redis = CustomRedis()

    with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {token}"}) as ws:
        assert ws.receive_json() == {"type": "ready"}

    assert len(created_pubsubs) == 1
    assert created_pubsubs[0].closed is True


def test_websocket_cleanup_runs_aclose_when_unsubscribe_raises_unexpected_error(test_env):
    seed_user(test_env, email="alice@example.com")
    client = test_env["client"]
    token = _login_token(client, "alice@example.com")

    created_pubsubs = []

    class UnexpectedUnsubscribePubSub(FakePubSub):
        async def unsubscribe(self, *channels: str):
            raise RuntimeError("unexpected unsubscribe failure")

    class CustomRedis(FakeRedis):
        def pubsub(self):
            ps = UnexpectedUnsubscribePubSub(self)
            created_pubsubs.append(ps)
            return ps

    client.app.state.redis = CustomRedis()

    with pytest.raises(RuntimeError, match="unexpected unsubscribe failure"):
        with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {token}"}) as ws:
            assert ws.receive_json() == {"type": "ready"}

    assert len(created_pubsubs) == 1
    assert created_pubsubs[0].closed is True


def test_websocket_cleanup_survives_cancellation_during_slow_cleanup(test_env):
    seed_user(test_env, email="alice@example.com")
    client = test_env["client"]
    token = _login_token(client, "alice@example.com")

    created_pubsubs = []

    class SlowCleanupPubSub(FakePubSub):
        async def unsubscribe(self, *channels: str):
            await asyncio.sleep(0.05)
            await super().unsubscribe(*channels)

    class CustomRedis(FakeRedis):
        def pubsub(self):
            ps = SlowCleanupPubSub(self)
            created_pubsubs.append(ps)
            return ps

    client.app.state.redis = CustomRedis()

    for _ in range(5):
        with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {token}"}) as ws:
            assert ws.receive_json() == {"type": "ready"}

    assert len(created_pubsubs) == 5
    assert all(ps.closed for ps in created_pubsubs)


def test_websocket_listener_unexpected_exception_is_not_suppressed(test_env, caplog):
    seed_user(test_env, email="alice@example.com")
    client = test_env["client"]
    token = _login_token(client, "alice@example.com")

    created_pubsubs = []

    class BrokenListenerPubSub(FakePubSub):
        async def listen(self):
            raise RuntimeError("unexpected pubsub listener crash")
            yield {}  # pragma: no cover

    class CustomRedis(FakeRedis):
        def pubsub(self):
            ps = BrokenListenerPubSub(self)
            created_pubsubs.append(ps)
            return ps

    client.app.state.redis = CustomRedis()

    with caplog.at_level(logging.ERROR, logger="app.routes.messages"):
        with pytest.raises(RuntimeError, match="unexpected pubsub listener crash"):
            with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {token}"}) as ws:
                assert ws.receive_json() == {"type": "ready"}

    assert len(created_pubsubs) == 1
    assert created_pubsubs[0].closed is True
    assert any("Unexpected error in WebSocket Redis pubsub listener" in rec.message for rec in caplog.records)


def test_websocket_closes_cleanly_on_redis_pubsub_disconnect_and_preserves_non_member_block(test_env, monkeypatch):
    seed_user(test_env, email="alice@example.com")
    seed_user(test_env, email="bob@example.com")
    seed_user(test_env, email="eve@example.com")
    client = test_env["client"]

    alice_token = _login_token(client, "alice@example.com")
    eve_token = _login_token(client, "eve@example.com")

    conv = client.post(
        "/api/v1/conversations",
        json={"email": "bob@example.com"},
        headers={"Authorization": f"Bearer {alice_token}"},
    )
    assert conv.status_code == 201
    conv_id = conv.json()["id"]
    monkeypatch.setattr(settings, "messaging_enabled", True)

    # Non-member check remains strictly enforced.
    with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {eve_token}"}) as ws_eve:
        assert ws_eve.receive_json() == {"type": "ready"}
        ws_eve.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "eve-msg-cleanup",
                "ciphertext": base64.b64encode(b"AES-GCM-CIPHERTEXT-0123456789").decode("ascii"),
            }
        )
        assert ws_eve.receive_json() == {"type": "error", "detail": "Conversation not found"}

    # Redis disconnect in pubsub.listen() closes the WebSocket with 1013 and runs aclose().
    created_pubsubs = []

    class DisconnectPubSub(FakePubSub):
        async def listen(self):
            await asyncio.sleep(0.01)
            raise RedisConnectionError("Redis pubsub connection lost")
            yield {}  # pragma: no cover

    class CustomRedis(FakeRedis):
        def pubsub(self):
            ps = DisconnectPubSub(self)
            created_pubsubs.append(ps)
            return ps

    client.app.state.redis = CustomRedis()
    with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {alice_token}"}) as ws_alice:
        assert ws_alice.receive_json() == {"type": "ready"}
        with pytest.raises(WebSocketDisconnect) as exc_info:
            ws_alice.receive_text()
        assert exc_info.value.code == 1013

    assert len(created_pubsubs) == 1
    assert created_pubsubs[0].closed is True
