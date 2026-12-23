import base64
import os

import pytest
import redis.asyncio as aioredis
from starlette.websockets import WebSocketDisconnect

from app.core.config import settings
from tests.conftest import seed_user

TEST_REDIS_URL = os.environ.get("TEST_REDIS_URL", "").strip()

pytestmark = pytest.mark.skipif(
    not TEST_REDIS_URL,
    reason="Set TEST_REDIS_URL (e.g. redis://redis:6379/15) to run live Redis integration tests",
)


@pytest.fixture
def live_redis(test_env):
    client = test_env["client"]
    assert client.portal is not None
    redis_client = aioredis.Redis.from_url(TEST_REDIS_URL, decode_responses=True)
    client.portal.call(redis_client.flushdb)
    yield redis_client
    client.portal.call(redis_client.flushdb)
    client.portal.call(redis_client.aclose)


def test_real_redis_rate_limiting_outage_fail_closed_and_recovery(test_env, live_redis, monkeypatch):
    seed_user(test_env, email="alice.redis@example.com")
    client = test_env["client"]
    app = client.app
    app.state.redis = live_redis

    monkeypatch.setattr(settings, "rate_limit_auth_per_ip", 2)
    monkeypatch.setattr(settings, "rate_limit_auth_per_account", 2)

    # 1. Real Redis allows within limit, then enforces 429.
    res1 = client.post("/api/v1/auth/login", json={"email": "alice.redis@example.com", "password": "StrongPassword123!"})
    assert res1.status_code == 200
    refresh_token = res1.cookies.get("sa_refresh")
    assert refresh_token

    client.cookies.clear()
    res2 = client.post("/api/v1/auth/login", json={"email": "alice.redis@example.com", "password": "StrongPassword123!"})
    assert res2.status_code == 200

    res3 = client.post("/api/v1/auth/login", json={"email": "alice.redis@example.com", "password": "StrongPassword123!"})
    assert res3.status_code == 429

    # 2. Simulate Redis connection loss -> auth/rate-limited routes fail closed with 503.
    dead_redis = aioredis.Redis.from_url("redis://127.0.0.1:1/15", decode_responses=True, socket_connect_timeout=0.2)
    app.state.redis = dead_redis
    outage_res = client.post("/api/v1/auth/login", json={"email": "alice.redis@example.com", "password": "StrongPassword123!"})
    assert outage_res.status_code == 503

    # WebSocket pre-accept rate limit / PubSub also fails closed during Redis outage.
    access_token = res2.json()["access_token"]
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {access_token}"}):
            pass

    client.portal.call(dead_redis.aclose)

    # 3. Restore real Redis + clear rate-limit key -> recovery succeeds and revoked tokens stay rejected.
    app.state.redis = live_redis
    client.portal.call(live_redis.flushdb)

    assert client.post("/api/v1/auth/logout-all", headers={"Authorization": f"Bearer {access_token}"}).status_code == 204
    client.cookies.clear()
    client.cookies.set("sa_refresh", refresh_token, path="/api/v1/auth")
    assert client.post("/api/v1/auth/refresh").status_code == 401


def test_real_redis_pubsub_websocket_cleanup_and_no_duplicate_delivery(test_env, live_redis, monkeypatch):
    alice = seed_user(test_env, email="alice.pubsub@example.com")
    bob = seed_user(test_env, email="bob.pubsub@example.com")
    client = test_env["client"]
    app = client.app
    app.state.redis = live_redis

    alice_token = client.post(
        "/api/v1/auth/login", json={"email": "alice.pubsub@example.com", "password": "StrongPassword123!"}
    ).json()["access_token"]
    client.cookies.clear()
    bob_token = client.post(
        "/api/v1/auth/login", json={"email": "bob.pubsub@example.com", "password": "StrongPassword123!"}
    ).json()["access_token"]

    conv_id = client.post(
        "/api/v1/conversations",
        json={"email": "bob.pubsub@example.com"},
        headers={"Authorization": f"Bearer {alice_token}"},
    ).json()["id"]

    monkeypatch.setattr(settings, "messaging_enabled", True)
    cipher = base64.b64encode(b"REAL-REDIS-AES-GCM-CIPHER").decode("ascii")

    with (
        client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {alice_token}"}) as ws_alice,
        client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {bob_token}"}) as ws_bob,
    ):
        assert ws_alice.receive_json() == {"type": "ready"}
        assert ws_bob.receive_json() == {"type": "ready"}

        ws_alice.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "redis-msg-1",
                "ciphertext": cipher,
            }
        )
        ack1 = ws_alice.receive_json()
        assert ack1["type"] == "ack"
        assert ack1["duplicate"] is False

        delivered = ws_bob.receive_json()
        assert delivered["type"] == "message"
        assert delivered["message_id"] == ack1["message_id"]

    # After disconnect, real Redis PUBSUB NUMSUB confirms clean unsubscribe/aclose.
    counts = dict(client.portal.call(live_redis.pubsub_numsub, f"user:{alice.id}", f"user:{bob.id}"))
    assert counts[f"user:{alice.id}"] == 0
    assert counts[f"user:{bob.id}"] == 0



    # Reconnect and retry same client_message_id -> idempotent ack, no duplicate delivery.
    with (
        client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {alice_token}"}) as ws_alice,
        client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {bob_token}"}) as ws_bob,
    ):
        assert ws_alice.receive_json() == {"type": "ready"}
        assert ws_bob.receive_json() == {"type": "ready"}

        ws_alice.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "redis-msg-1",
                "ciphertext": cipher,
            }
        )
        ack_dup = ws_alice.receive_json()
        assert ack_dup == {
            "type": "ack",
            "client_message_id": "redis-msg-1",
            "message_id": ack1["message_id"],
            "duplicate": True,
        }

    inbox = client.get("/api/v1/messages/inbox", headers={"Authorization": f"Bearer {bob_token}"})
    assert inbox.status_code == 200
    assert len(inbox.json()) == 1
