import asyncio

from sqlalchemy import select

from app.core.config import settings
from app.models import RefreshSession, User
from tests.conftest import seed_user


def test_legacy_registration_disabled_by_default_and_invite_gated_when_enabled(test_env, monkeypatch):
    client = test_env["client"]

    disabled = client.post(
        "/api/v1/auth/register",
        json={"email": "new@example.com", "password": "StrongPassword123!", "display_name": "New User"},
    )
    assert disabled.status_code == 403

    monkeypatch.setattr(settings, "legacy_registration_enabled", True)
    monkeypatch.setattr(settings, "legacy_registration_invite_token", "super-invite-secret-token")

    missing_invite = client.post(
        "/api/v1/auth/register",
        json={"email": "new@example.com", "password": "StrongPassword123!", "display_name": "New User"},
    )
    assert missing_invite.status_code == 403

    bad_invite = client.post(
        "/api/v1/auth/register",
        json={
            "email": "new@example.com",
            "password": "StrongPassword123!",
            "display_name": "New User",
            "invite_token": "wrong-token",
        },
    )
    assert bad_invite.status_code == 403

    whitespace_name = client.post(
        "/api/v1/auth/register",
        json={
            "email": "new@example.com",
            "password": "StrongPassword123!",
            "display_name": "   \t  ",
            "invite_token": "super-invite-secret-token",
        },
    )
    assert whitespace_name.status_code == 422

    control_char_name = client.post(
        "/api/v1/auth/register",
        json={
            "email": "new@example.com",
            "password": "StrongPassword123!",
            "display_name": "Alice\nAdmin",
            "invite_token": "super-invite-secret-token",
        },
    )
    assert control_char_name.status_code == 422

    created = client.post(
        "/api/v1/auth/register",
        json={
            "email": "new@example.com",
            "password": "StrongPassword123!",
            "display_name": "  Alice   Morgan  ",
            "invite_token": "super-invite-secret-token",
        },
    )
    assert created.status_code == 201
    access_token = created.json()["access_token"]
    me = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {access_token}"})
    assert me.status_code == 200
    assert me.json()["display_name"] == "Alice   Morgan"


def test_inactive_account_cannot_login(test_env):
    seed_user(test_env, email="inactive@example.com", password="StrongPassword123!", is_active=False)
    client = test_env["client"]

    response = client.post(
        "/api/v1/auth/login",
        json={"email": "inactive@example.com", "password": "StrongPassword123!"},
    )
    assert response.status_code == 401
    assert "sa_refresh" not in response.cookies


def test_refresh_rotation_and_replay_revokes_entire_family_and_active_tokens(test_env):
    user = seed_user(test_env, email="alice@example.com", password="StrongPassword123!")
    client = test_env["client"]

    login1 = client.post("/api/v1/auth/login", json={"email": "alice@example.com", "password": "StrongPassword123!"})
    assert login1.status_code == 200
    refresh_1 = login1.cookies.get("sa_refresh")
    access_1 = login1.json()["access_token"]
    assert refresh_1

    # Independent second session on another browser/device.
    client.cookies.clear()
    login2 = client.post("/api/v1/auth/login", json={"email": "alice@example.com", "password": "StrongPassword123!"})
    assert login2.status_code == 200
    refresh_other_session = login2.cookies.get("sa_refresh")
    access_other_session = login2.json()["access_token"]

    # Rotate first session cleanly.
    client.cookies.clear()
    client.cookies.set("sa_refresh", refresh_1, path="/api/v1/auth")
    rotated = client.post("/api/v1/auth/refresh")
    assert rotated.status_code == 200
    refresh_2 = rotated.cookies.get("sa_refresh")
    access_2 = rotated.json()["access_token"]
    assert refresh_2 and refresh_2 != refresh_1

    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {access_2}"}).status_code == 200

    # Replay the already-used refresh_1 token -> must detect reuse and revoke ALL sessions for Alice.
    client.cookies.clear()
    client.cookies.set("sa_refresh", refresh_1, path="/api/v1/auth")
    replay = client.post("/api/v1/auth/refresh")
    assert replay.status_code == 401
    assert "reuse" in replay.json()["detail"].lower()

    # The legitimate rotated token and second independent session must now BOTH be invalidated.
    client.cookies.clear()
    client.cookies.set("sa_refresh", refresh_2, path="/api/v1/auth")
    assert client.post("/api/v1/auth/refresh").status_code == 401
    client.cookies.clear()
    client.cookies.set("sa_refresh", refresh_other_session, path="/api/v1/auth")
    assert client.post("/api/v1/auth/refresh").status_code == 401
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {access_1}"}).status_code == 401
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {access_2}"}).status_code == 401
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {access_other_session}"}).status_code == 401

    async def _all_revoked():
        async with test_env["session_local"]() as db:
            rows = (await db.execute(select(RefreshSession).where(RefreshSession.user_id == user.id))).scalars().all()
            assert rows and all(row.revoked for row in rows)
            refreshed_user = await db.get(User, user.id)
            assert refreshed_user.token_version >= 1

    asyncio.run(_all_revoked())


def test_logout_and_logout_all_immediately_invalidate_protected_endpoints(test_env):
    seed_user(test_env, email="bob@example.com", password="StrongPassword123!")
    client = test_env["client"]

    s1 = client.post("/api/v1/auth/login", json={"email": "bob@example.com", "password": "StrongPassword123!"})
    t1 = s1.json()["access_token"]
    c1 = s1.cookies.get("sa_refresh")

    client.cookies.clear()
    s2 = client.post("/api/v1/auth/login", json={"email": "bob@example.com", "password": "StrongPassword123!"})
    t2 = s2.json()["access_token"]
    c2 = s2.cookies.get("sa_refresh")

    # Logout session 1 only: session 1 dies immediately, session 2 remains active.
    client.cookies.clear()
    client.cookies.set("sa_refresh", c1, path="/api/v1/auth")
    out1 = client.post("/api/v1/auth/logout")
    assert out1.status_code == 204
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {t1}"}).status_code == 401
    client.cookies.clear()
    client.cookies.set("sa_refresh", c1, path="/api/v1/auth")
    assert client.post("/api/v1/auth/refresh").status_code == 401
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {t2}"}).status_code == 200

    # Add session 3 then call logout-all from session 2: BOTH session 2 and 3 die immediately.
    client.cookies.clear()
    s3 = client.post("/api/v1/auth/login", json={"email": "bob@example.com", "password": "StrongPassword123!"})
    t3 = s3.json()["access_token"]
    c3 = s3.cookies.get("sa_refresh")

    client.cookies.clear()
    out_all = client.post("/api/v1/auth/logout-all", headers={"Authorization": f"Bearer {t2}"})
    assert out_all.status_code == 204
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {t2}"}).status_code == 401
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {t3}"}).status_code == 401
    client.cookies.clear()
    client.cookies.set("sa_refresh", c2, path="/api/v1/auth")
    assert client.post("/api/v1/auth/refresh").status_code == 401
    client.cookies.clear()
    client.cookies.set("sa_refresh", c3, path="/api/v1/auth")
    assert client.post("/api/v1/auth/refresh").status_code == 401


def test_auth_rate_limiting_temporary_window_and_redis_fail_safe(test_env, monkeypatch):
    user = seed_user(test_env, email="carol@example.com", password="StrongPassword123!")
    client = test_env["client"]
    monkeypatch.setattr(settings, "rate_limit_auth_per_account", 2)
    monkeypatch.setattr(settings, "rate_limit_auth_per_ip", 5)

    for _ in range(2):
        r = client.post("/api/v1/auth/login", json={"email": "carol@example.com", "password": "wrong-password"})
        assert r.status_code == 401

    throttled = client.post("/api/v1/auth/login", json={"email": "carol@example.com", "password": "StrongPassword123!"})
    assert throttled.status_code == 429
    assert int(throttled.headers["retry-after"]) >= 1

    # Verify account itself was NOT permanently locked/deactivated once window resets.
    async def _check_active_and_expire():
        async with test_env["session_local"]() as db:
            db_user = await db.get(User, user.id)
            assert db_user.is_active is True
        test_env["redis"].store.clear()

    asyncio.run(_check_active_and_expire())
    recovered = client.post("/api/v1/auth/login", json={"email": "carol@example.com", "password": "StrongPassword123!"})
    assert recovered.status_code == 200

    # Redis outage must fail safely (503, never 500 or bypass rate limits).
    test_env["redis"].unavailable = True
    outage = client.post("/api/v1/auth/login", json={"email": "carol@example.com", "password": "StrongPassword123!"})
    assert outage.status_code == 503
    assert "redis" not in outage.json()["detail"].lower() or "rate limiting" in outage.json()["detail"].lower()


def test_remember_me_cookie_lifetime_and_session_manager_endpoints(test_env):
    seed_user(test_env, email="dave@example.com", password="StrongPassword123!")
    seed_user(test_env, email="erin@example.com", password="StrongPassword123!")
    client = test_env["client"]

    # Remember-me false -> browser session cookie (no Max-Age) and shorter bounded server expiry.
    client.cookies.clear()
    short_login = client.post(
        "/api/v1/auth/login",
        json={
            "email": "dave@example.com",
            "password": "StrongPassword123!",
            "remember_me": False,
            "device_name": "Temporary Tab",
            "platform": "Desktop Web",
        },
    )
    assert short_login.status_code == 200
    short_cookie_header = "; ".join(short_login.headers.get_list("set-cookie"))
    assert "Max-Age=" not in short_cookie_header
    short_access = short_login.json()["access_token"]

    # Remember-me true -> persistent Max-Age cookie and longer bounded server expiry.
    client.cookies.clear()
    long_login = client.post(
        "/api/v1/auth/login",
        json={
            "email": "dave@example.com",
            "password": "StrongPassword123!",
            "remember_me": True,
            "device_name": "Phone Browser",
            "platform": "Android Chrome",
        },
    )
    assert long_login.status_code == 200
    long_cookie_header = "; ".join(long_login.headers.get_list("set-cookie"))
    assert f"Max-Age={settings.refresh_token_days * 86400}" in long_cookie_header
    long_access = long_login.json()["access_token"]

    # Third session for revoke-one test.
    client.cookies.clear()
    extra_login = client.post(
        "/api/v1/auth/login",
        json={
            "email": "dave@example.com",
            "password": "StrongPassword123!",
            "remember_me": True,
            "device_name": "Tablet Browser",
        },
    )
    assert extra_login.status_code == 200
    extra_access = extra_login.json()["access_token"]

    # Another user must never see or revoke Dave's sessions.
    client.cookies.clear()
    erin_login = client.post("/api/v1/auth/login", json={"email": "erin@example.com", "password": "StrongPassword123!"})
    erin_access = erin_login.json()["access_token"]

    listed = client.get("/api/v1/auth/sessions", headers={"Authorization": f"Bearer {long_access}"})
    assert listed.status_code == 200
    sessions = listed.json()
    assert len(sessions) == 3
    current = next(item for item in sessions if item["is_current"])
    assert current["remember_me"] is True
    assert current["device_name"] == "Phone Browser"
    assert current["platform"] == "Android Chrome"
    assert current["status"] == "active"

    temp_session = next(item for item in sessions if item["device_name"] == "Temporary Tab")
    assert temp_session["remember_me"] is False

    # Cross-user revoke fails cleanly.
    cross_revoke = client.delete(
        f"/api/v1/auth/sessions/{temp_session['session_id']}",
        headers={"Authorization": f"Bearer {erin_access}"},
    )
    assert cross_revoke.status_code == 404

    # Single-session revoke kills only Temporary Tab.
    revoke_one = client.delete(
        f"/api/v1/auth/sessions/{temp_session['session_id']}",
        headers={"Authorization": f"Bearer {long_access}"},
    )
    assert revoke_one.status_code == 204
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {short_access}"}).status_code == 401
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {extra_access}"}).status_code == 200

    # Sign out other sessions kills Tablet Browser while keeping current Phone Browser alive.
    revoke_others = client.post(
        "/api/v1/auth/sessions/revoke-others",
        headers={"Authorization": f"Bearer {long_access}"},
    )
    assert revoke_others.status_code == 200
    assert revoke_others.json()["revoked_count"] >= 1
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {extra_access}"}).status_code == 401
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {long_access}"}).status_code == 200
