from app.core.config import settings
from tests.conftest import seed_user


def _login_token(client, email: str, password: str = "StrongPassword123!") -> str:
    client.cookies.clear()
    res = client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert res.status_code == 200
    return res.json()["access_token"]


def test_contacts_and_conversations_uniform_privacy_and_rate_limits(test_env, monkeypatch):
    seed_user(test_env, email="alice@example.com", display_name="Alice")
    seed_user(test_env, email="bob@example.com", display_name="Bob", is_discoverable=True)
    seed_user(test_env, email="hidden@example.com", display_name="Hidden", is_discoverable=False)
    seed_user(test_env, email="inactive@example.com", display_name="Inactive", is_active=False)

    client = test_env["client"]
    alice_token = _login_token(client, "alice@example.com")
    headers = {"Authorization": f"Bearer {alice_token}"}

    # Missing, inactive, self, and non-discoverable accounts all share identical 404 detail.
    details = set()
    for target in ("nobody@example.com", "inactive@example.com", "alice@example.com", "hidden@example.com"):
        r = client.get("/api/v1/contacts/search", params={"email": target}, headers=headers)
        assert r.status_code == 404
        details.add(r.json()["detail"])
    assert len(details) == 1

    # Discoverable user resolves without leaking unnecessary email fields beyond query.
    found = client.get("/api/v1/contacts/search", params={"email": "bob@example.com"}, headers=headers)
    assert found.status_code == 200
    assert found.json()["display_name"] == "Bob"
    assert "email" not in found.json()

    # Non-discoverable peer cannot be initiated via conversations; discoverable peer succeeds.
    hidden_conv = client.post("/api/v1/conversations", json={"email": "hidden@example.com"}, headers=headers)
    missing_conv = client.post("/api/v1/conversations", json={"email": "nobody@example.com"}, headers=headers)
    assert hidden_conv.status_code == 404
    assert missing_conv.status_code == 404
    assert hidden_conv.json()["detail"] == missing_conv.json()["detail"]

    conv = client.post("/api/v1/conversations", json={"email": "bob@example.com"}, headers=headers)
    assert conv.status_code == 201
    assert conv.json()["created"] is True

    # Even if Bob opts out of discovery later, Alice can still reopen the existing conversation.
    bob_token = _login_token(client, "bob@example.com")
    priv = client.post("/api/v1/auth/privacy", params={"discoverable": "false"}, headers={"Authorization": f"Bearer {bob_token}"})
    assert priv.status_code == 200 and priv.json()["is_discoverable"] is False

    reopened = client.post("/api/v1/conversations", json={"email": "bob@example.com"}, headers=headers)
    assert reopened.status_code == 201
    assert reopened.json()["created"] is False

    # Enforce per-user rate limit on contacts search and conversations.
    monkeypatch.setattr(settings, "rate_limit_contacts_per_user", 1)
    test_env["redis"].store.clear()
    assert client.get("/api/v1/contacts/search", params={"email": "nobody@example.com"}, headers=headers).status_code == 404
    limited = client.get("/api/v1/contacts/search", params={"email": "nobody@example.com"}, headers=headers)
    assert limited.status_code == 429

    monkeypatch.setattr(settings, "rate_limit_conversations_per_user", 1)
    test_env["redis"].store.clear()
    assert client.get("/api/v1/conversations", headers=headers).status_code == 200
    assert client.get("/api/v1/conversations", headers=headers).status_code == 429


def test_request_size_limits_and_security_headers(test_env, monkeypatch):
    seed_user(test_env, email="alice@example.com")
    client = test_env["client"]
    token = _login_token(client, "alice@example.com")

    me = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me.status_code == 200
    assert me.headers["x-content-type-options"] == "nosniff"
    assert me.headers["x-frame-options"] == "DENY"
    assert me.headers["cache-control"] == "private, no-store"

    monkeypatch.setattr(settings, "max_json_body_bytes", 128)
    oversized = client.post(
        "/api/v1/conversations",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        content=b'{"email":"' + (b"a" * 200) + b'@example.com"}',
    )
    assert oversized.status_code == 413
