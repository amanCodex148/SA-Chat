import base64

import pytest
from starlette.websockets import WebSocketDisconnect

from app.core.config import settings
from tests.conftest import seed_user


def _login_token(client, email: str) -> str:
    client.cookies.clear()
    res = client.post("/api/v1/auth/login", json={"email": email, "password": "StrongPassword123!"})
    assert res.status_code == 200
    return res.json()["access_token"]


def test_websocket_pre_accept_auth_and_origin_enforcement(test_env):
    seed_user(test_env, email="alice@example.com")
    client = test_env["client"]
    token = _login_token(client, "alice@example.com")

    # Missing authentication rejected before accept.
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/v1/ws"):
            pass

    # Invalid token rejected before accept.
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/v1/ws", headers={"Authorization": "Bearer not-a-jwt"}):
            pass

    # Disallowed Origin rejected before accept even with valid token.
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            "/api/v1/ws",
            headers={"Authorization": f"Bearer {token}", "Origin": "https://evil.example"},
        ):
            pass

    # Subprotocol authentication accepted cleanly and reuses shared app.state.redis.
    with client.websocket_connect(
        "/api/v1/ws",
        headers={"Origin": "http://localhost:5173"},
        subprotocols=["sa-chat", f"bearer.{token}"],
    ) as ws:
        ready = ws.receive_json()
        assert ready == {"type": "ready"}
    assert test_env["redis"].closed is False

    # Revoked session cannot open WebSocket.
    assert client.post("/api/v1/auth/logout-all", headers={"Authorization": f"Bearer {token}"}).status_code == 204
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {token}"}):
            pass


def test_websocket_messaging_bounds_duplicate_idempotency_and_rate_limit(test_env, monkeypatch):
    seed_user(test_env, email="alice@example.com")
    seed_user(test_env, email="bob@example.com")
    seed_user(test_env, email="eve@example.com")
    client = test_env["client"]

    alice_token = _login_token(client, "alice@example.com")
    bob_token = _login_token(client, "bob@example.com")
    eve_token = _login_token(client, "eve@example.com")

    conv = client.post(
        "/api/v1/conversations",
        json={"email": "bob@example.com"},
        headers={"Authorization": f"Bearer {alice_token}"},
    )
    assert conv.status_code == 201
    conv_id = conv.json()["id"]

    valid_cipher = base64.b64encode(b"AES-GCM-CIPHERTEXT-0123456789").decode("ascii")

    # Disabled when MESSAGING_ENABLED=false.
    with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {alice_token}"}) as ws:
        assert ws.receive_json() == {"type": "ready"}
        ws.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "msg-1",
                "ciphertext": valid_cipher,
            }
        )
        err = ws.receive_json()
        assert err["type"] == "error"

    monkeypatch.setattr(settings, "messaging_enabled", True)
    monkeypatch.setattr(settings, "ws_max_frame_bytes", 1024)

    with (
        client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {alice_token}"}) as ws_alice,
        client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {bob_token}"}) as ws_bob,
    ):
        assert ws_alice.receive_json() == {"type": "ready"}
        assert ws_bob.receive_json() == {"type": "ready"}

        # Oversized frame rejected.
        ws_alice.send_text("{" + ("\"a\":\"x\"," * 200) + "\"type\":\"message\"}")
        assert ws_alice.receive_json()["detail"] == "Payload exceeds maximum frame size"

        # Invalid/oversized IDs rejected.
        ws_alice.send_json(
            {
                "type": "message",
                "conversation_id": "x" * 40,
                "client_message_id": "msg-1",
                "ciphertext": valid_cipher,
            }
        )
        assert ws_alice.receive_json()["type"] == "error"

        # Send valid encrypted envelope -> single ack + peer delivery.
        ws_alice.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "msg-1",
                "ciphertext": valid_cipher,
            }
        )
        ack1 = ws_alice.receive_json()
        assert ack1["type"] == "ack"
        assert ack1["client_message_id"] == "msg-1"
        assert ack1["duplicate"] is False

        delivered = ws_bob.receive_json()
        assert delivered["type"] == "message"
        assert delivered["message_id"] == ack1["message_id"]
        assert delivered["ciphertext"] == valid_cipher

        # Duplicate client_message_id returns idempotent ack WITHOUT broadcasting duplicate message to Bob.
        ws_alice.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "msg-1",
                "ciphertext": valid_cipher,
            }
        )
        ack_dup = ws_alice.receive_json()
        assert ack_dup == {
            "type": "ack",
            "client_message_id": "msg-1",
            "message_id": ack1["message_id"],
            "duplicate": True,
        }

        # Conflicting ciphertext for same client_message_id is rejected.
        other_cipher = base64.b64encode(b"DIFFERENT-CIPHERTEXT-0123456789").decode("ascii")
        ws_alice.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "msg-1",
                "ciphertext": other_cipher,
            }
        )
        conflict = ws_alice.receive_json()
        assert conflict["type"] == "error"
        assert "conflicting" in conflict["detail"].lower()

        # Verify inbox contains exactly 1 stored envelope, not duplicates.
        inbox = client.get("/api/v1/messages/inbox", headers={"Authorization": f"Bearer {bob_token}"})
        assert inbox.status_code == 200
        assert len(inbox.json()) == 1

        # Rate limit WS messages cleanly.
        monkeypatch.setattr(settings, "rate_limit_ws_messages_per_user", 1)
        test_env["redis"].store.clear()
        ws_alice.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "msg-2",
                "ciphertext": valid_cipher,
            }
        )
        assert ws_alice.receive_json()["type"] == "ack"
        ws_alice.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "msg-3",
                "ciphertext": valid_cipher,
            }
        )
        throttled = ws_alice.receive_json()
        assert throttled["type"] == "error"
        assert "too many" in throttled["detail"].lower()

    # Non-member cannot post into Alice/Bob conversation.
    with client.websocket_connect("/api/v1/ws", headers={"Authorization": f"Bearer {eve_token}"}) as ws_eve:
        assert ws_eve.receive_json() == {"type": "ready"}
        ws_eve.send_json(
            {
                "type": "message",
                "conversation_id": conv_id,
                "client_message_id": "eve-msg-1",
                "ciphertext": valid_cipher,
            }
        )
        assert ws_eve.receive_json() == {"type": "error", "detail": "Conversation not found"}
