import base64

from app.core.config import settings
from app.routes.devices import device_pop_message
from tests.conftest import generate_ed25519_keypair, seed_user


def _login(client, email: str, *, device_id: str | None = None):
    client.cookies.clear()
    payload = {"email": email, "password": "StrongPassword123!"}
    if device_id is not None:
        payload["device_id"] = device_id
    res = client.post("/api/v1/auth/login", json=payload)
    assert res.status_code == 200
    return res.json()["access_token"], res.cookies.get("sa_refresh")


def _register_signed_device(client, token: str, label: str = "Laptop"):
    challenge = client.post("/api/v1/devices/challenge", headers={"Authorization": f"Bearer {token}"})
    assert challenge.status_code == 200
    challenge_id = challenge.json()["challenge_id"]

    me = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me.status_code == 200
    user_id = me.json()["id"]

    priv, pub_bytes = generate_ed25519_keypair()
    prekey = b"K" * 32
    msg = device_pop_message(challenge_id, user_id, pub_bytes, prekey)
    sig = priv.sign(msg)

    res = client.post(
        "/api/v1/devices",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "label": label,
            "identity_key": base64.b64encode(pub_bytes).decode("ascii"),
            "signed_prekey": base64.b64encode(prekey).decode("ascii"),
            "challenge_id": challenge_id,
            "signature": base64.b64encode(sig).decode("ascii"),
        },
    )
    return res, priv, pub_bytes, prekey, challenge_id


def test_device_pop_challenge_binding_and_revocation(test_env, monkeypatch):
    user = seed_user(test_env, email="alice@example.com")
    client = test_env["client"]
    token_a, refresh_a = _login(client, "alice@example.com")

    # Reject forged PoP signature and expired/invalid challenge.
    challenge = client.post("/api/v1/devices/challenge", headers={"Authorization": f"Bearer {token_a}"}).json()["challenge_id"]
    priv1, pub1 = generate_ed25519_keypair()
    priv2, _ = generate_ed25519_keypair()
    prekey = b"P" * 32
    bad_sig = priv2.sign(device_pop_message(challenge, user.id, pub1, prekey))
    forged = client.post(
        "/api/v1/devices",
        headers={"Authorization": f"Bearer {token_a}"},
        json={
            "label": "Forged",
            "identity_key": base64.b64encode(pub1).decode("ascii"),
            "signed_prekey": base64.b64encode(prekey).decode("ascii"),
            "challenge_id": challenge,
            "signature": base64.b64encode(bad_sig).decode("ascii"),
        },
    )
    assert forged.status_code == 422

    # Challenge was consumed atomically on first try -> replaying same challenge must fail.
    good_sig = priv1.sign(device_pop_message(challenge, user.id, pub1, prekey))
    replayed = client.post(
        "/api/v1/devices",
        headers={"Authorization": f"Bearer {token_a}"},
        json={
            "label": "Replay",
            "identity_key": base64.b64encode(pub1).decode("ascii"),
            "signed_prekey": base64.b64encode(prekey).decode("ascii"),
            "challenge_id": challenge,
            "signature": base64.b64encode(good_sig).decode("ascii"),
        },
    )
    assert replayed.status_code == 400

    # Whitespace-only label rejected.
    whitespace = client.post(
        "/api/v1/devices",
        headers={"Authorization": f"Bearer {token_a}"},
        json={
            "label": "   ",
            "identity_key": base64.b64encode(pub1).decode("ascii"),
            "signed_prekey": base64.b64encode(prekey).decode("ascii"),
            "challenge_id": "challengelong",
            "signature": base64.b64encode(good_sig).decode("ascii"),
        },
    )
    assert whitespace.status_code == 422

    # Register Device A on Session A -> binds Session A to Device A.
    dev_a_res, _, pub_a, prekey_a, _ = _register_signed_device(client, token_a, label="  MacBook Pro  ")
    assert dev_a_res.status_code == 201
    dev_a_id = dev_a_res.json()["id"]
    assert dev_a_res.json()["label"] == "MacBook Pro"
    assert dev_a_res.json()["bound_to_session"] is True

    # Register Device B on Session B -> binds Session B to Device B.
    token_b, refresh_b = _login(client, "alice@example.com")
    dev_b_res, _, _, _, _ = _register_signed_device(client, token_b, label="Phone")
    assert dev_b_res.status_code == 201
    dev_b_id = dev_b_res.json()["id"]
    assert dev_b_id != dev_a_id

    # Duplicate active identity key fails with 409.
    ch2 = client.post("/api/v1/devices/challenge", headers={"Authorization": f"Bearer {token_b}"}).json()["challenge_id"]
    dup_sig = priv1.sign(device_pop_message(ch2, user.id, pub1, prekey))
    # First register priv1 cleanly, then try duplicating pub_a
    # Attempt duplicate using fresh key registered on token_b? Let's test direct pub1 duplicate:
    first_pub1 = client.post(
        "/api/v1/devices",
        headers={"Authorization": f"Bearer {token_b}"},
        json={
            "label": "Tablet",
            "identity_key": base64.b64encode(pub1).decode("ascii"),
            "signed_prekey": base64.b64encode(prekey).decode("ascii"),
            "challenge_id": ch2,
            "signature": base64.b64encode(dup_sig).decode("ascii"),
        },
    )
    assert first_pub1.status_code == 201
    ch3 = client.post("/api/v1/devices/challenge", headers={"Authorization": f"Bearer {token_b}"}).json()["challenge_id"]
    dup_sig2 = priv1.sign(device_pop_message(ch3, user.id, pub1, prekey))
    dup = client.post(
        "/api/v1/devices",
        headers={"Authorization": f"Bearer {token_b}"},
        json={
            "label": "Tablet Dup",
            "identity_key": base64.b64encode(pub1).decode("ascii"),
            "signed_prekey": base64.b64encode(prekey).decode("ascii"),
            "challenge_id": ch3,
            "signature": base64.b64encode(dup_sig2).decode("ascii"),
        },
    )
    assert dup.status_code == 409

    # Enforce active device cap.
    monkeypatch.setattr(settings, "max_devices_per_user", 3)
    capped_res, _, _, _, _ = _register_signed_device(client, token_b, label="Fourth")
    assert capped_res.status_code == 400

    # Revoking Device A from Device B immediately kills Session A's access and refresh tokens,
    # while Session B stays valid and login with revoked Device A fails.
    rev = client.delete(f"/api/v1/devices/{dev_a_id}", headers={"Authorization": f"Bearer {token_b}"})
    assert rev.status_code == 204
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_a}"}).status_code == 401
    client.cookies.clear()
    client.cookies.set("sa_refresh", refresh_a, path="/api/v1/auth")
    assert client.post("/api/v1/auth/refresh").status_code == 401

    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_b}"}).status_code == 200
    client.cookies.clear()
    client.cookies.set("sa_refresh", refresh_b, path="/api/v1/auth")
    assert client.post("/api/v1/auth/refresh").status_code == 200

    client.cookies.clear()
    bad_login = client.post(
        "/api/v1/auth/login",
        json={"email": "alice@example.com", "password": "StrongPassword123!", "device_id": dev_a_id},
    )
    assert bad_login.status_code == 401


def test_uploads_quotas_authorization_and_delivery_headers(test_env, monkeypatch):
    seed_user(test_env, email="alice@example.com")
    seed_user(test_env, email="bob@example.com")
    seed_user(test_env, email="eve@example.com")

    client = test_env["client"]
    alice_token, _ = _login(client, "alice@example.com")
    bob_token, _ = _login(client, "bob@example.com")
    eve_token, _ = _login(client, "eve@example.com")

    conv = client.post(
        "/api/v1/conversations",
        json={"email": "bob@example.com"},
        headers={"Authorization": f"Bearer {alice_token}"},
    )
    assert conv.status_code == 201
    conv_id = conv.json()["id"]

    # Wrong content-type and empty payload rejected.
    assert client.post(
        "/api/v1/files",
        headers={"Authorization": f"Bearer {alice_token}", "Content-Type": "text/plain"},
        content=b"hello",
    ).status_code == 415
    assert client.post(
        "/api/v1/files",
        headers={"Authorization": f"Bearer {alice_token}", "Content-Type": "application/octet-stream"},
        content=b"",
    ).status_code == 400

    # Non-member cannot upload scoped to a conversation they don't belong to.
    assert client.post(
        "/api/v1/files",
        params={"conversation_id": conv_id},
        headers={"Authorization": f"Bearer {eve_token}", "Content-Type": "application/octet-stream"},
        content=b"cipher-bytes-1234",
    ).status_code == 404

    # Quota and max upload size enforcement.
    monkeypatch.setattr(settings, "max_upload_bytes", 100)
    monkeypatch.setattr(settings, "user_storage_quota_bytes", 120)

    too_big = client.post(
        "/api/v1/files",
        headers={"Authorization": f"Bearer {alice_token}", "Content-Type": "application/octet-stream"},
        content=b"X" * 101,
    )
    assert too_big.status_code == 413

    payload = b"ENCRYPTED_BLOB_PAYLOAD_60_BYTES_____________________________"
    up1 = client.post(
        "/api/v1/files",
        params={"conversation_id": conv_id},
        headers={"Authorization": f"Bearer {alice_token}", "Content-Type": "application/octet-stream"},
        content=payload,
    )
    assert up1.status_code == 201
    file_id = up1.json()["file_id"]
    assert up1.json()["size"] == len(payload)

    # Next 70-byte upload pushes total above 120-byte quota -> 413.
    quota_hit = client.post(
        "/api/v1/files",
        headers={"Authorization": f"Bearer {alice_token}", "Content-Type": "application/octet-stream"},
        content=b"Y" * 70,
    )
    assert quota_hit.status_code == 413

    # Owner and peer conversation member can download with safe attachment headers; Eve cannot.
    for tok in (alice_token, bob_token):
        dl = client.get(f"/api/v1/files/{file_id}", headers={"Authorization": f"Bearer {tok}"})
        assert dl.status_code == 200
        assert dl.content == payload
        assert dl.headers["content-disposition"].startswith("attachment;")
        assert dl.headers["x-content-type-options"] == "nosniff"
        assert "sandbox" in dl.headers["content-security-policy"]
        assert dl.headers["cache-control"] == "private, no-store"

    assert client.get(f"/api/v1/files/{file_id}", headers={"Authorization": f"Bearer {eve_token}"}).status_code == 404
    assert client.get("/api/v1/files/not-a-uuid", headers={"Authorization": f"Bearer {alice_token}"}).status_code == 404

    # Peer cannot delete owner's file; owner can delete and reclaim quota.
    assert client.delete(f"/api/v1/files/{file_id}", headers={"Authorization": f"Bearer {bob_token}"}).status_code == 404
    assert client.delete(f"/api/v1/files/{file_id}", headers={"Authorization": f"Bearer {alice_token}"}).status_code == 204
    assert client.post(
        "/api/v1/files",
        headers={"Authorization": f"Bearer {alice_token}", "Content-Type": "application/octet-stream"},
        content=b"Y" * 70,
    ).status_code == 201

    # Rate limit check on uploads.
    monkeypatch.setattr(settings, "rate_limit_uploads_per_user", 1)
    test_env["redis"].store.clear()
    assert client.get("/api/v1/files/00000000-0000-0000-0000-000000000000", headers={"Authorization": f"Bearer {alice_token}"}).status_code == 404
    assert client.get("/api/v1/files/00000000-0000-0000-0000-000000000000", headers={"Authorization": f"Bearer {alice_token}"}).status_code == 429
