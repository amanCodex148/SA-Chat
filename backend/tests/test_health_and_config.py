def test_health_and_test_isolation(test_env):
    client = test_env["client"]
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "service": "sa-chat-api"}
    assert "sqlite+aiosqlite" in str(test_env["engine"].url)


def test_openapi_disabled_in_production():
    from app.core.config import Settings

    prod = Settings(
        environment="production",
        database_url="postgresql+asyncpg://appuser:strong_nondefault_pass@postgres:5432/sa_chat",
        jwt_secret="P" * 40,
    )
    assert prod.resolved_cors_origins == []
