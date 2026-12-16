from pathlib import Path

import pytest
import yaml

from app.core.config import Settings

REPO_ROOT = Path(__file__).resolve().parents[2]


class _ComposeSafeLoader(yaml.SafeLoader):
    pass


def _construct_compose_tag(loader, node):
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node)
    if isinstance(node, yaml.MappingNode):
        return loader.construct_mapping(node)
    return loader.construct_scalar(node)


_ComposeSafeLoader.add_constructor("!reset", _construct_compose_tag)
_ComposeSafeLoader.add_constructor("!override", _construct_compose_tag)


def _prod_env(**overrides) -> dict[str, str]:
    base = {
        "environment": "production",
        "database_url": "postgresql+asyncpg://sa_chat:StrongProdPass123!@postgres:5432/sa_chat",
        "redis_url": "redis://redis:6379/0",
        "jwt_secret": "prod-jwt-secret-with-at-least-32-random-chars-0123",
        "cors_origins": "https://chat.example.com",
    }
    base.update(overrides)
    return base


def test_production_settings_validation_rejects_insecure_values():
    # Valid production config succeeds.
    ok = Settings(_env_file=None, **_prod_env())
    assert ok.environment == "production"
    assert ok.resolved_cors_origins == ["https://chat.example.com"]

    # Rejects short or placeholder JWT secret.
    with pytest.raises(ValueError, match="JWT_SECRET"):
        Settings(_env_file=None, **_prod_env(jwt_secret="too-short"))
    with pytest.raises(ValueError, match="JWT_SECRET"):
        Settings(_env_file=None, **_prod_env(jwt_secret="replace-with-a-strong-local-jwt-secret"))

    # Rejects placeholder database passwords.
    for bad_pw in ("sa_chat_dev", "replace-this", "replace-with-a-strong-local-password", "changeme"):
        with pytest.raises(ValueError, match="DATABASE_URL"):
            Settings(_env_file=None, **_prod_env(database_url=f"postgresql+asyncpg://sa_chat:{bad_pw}@postgres:5432/sa_chat"))

    # Rejects wildcard or non-HTTPS CORS origins.
    with pytest.raises(ValueError, match="CORS_ORIGINS"):
        Settings(_env_file=None, **_prod_env(cors_origins="*"))
    with pytest.raises(ValueError, match="CORS_ORIGINS"):
        Settings(_env_file=None, **_prod_env(cors_origins="http://chat.example.com"))

    # Rejects short invite token when legacy registration is enabled in production.
    with pytest.raises(ValueError, match="LEGACY_REGISTRATION_INVITE_TOKEN"):
        Settings(
            _env_file=None,
            **_prod_env(legacy_registration_enabled="true", legacy_registration_invite_token="short"),
        )


def test_compose_production_architecture_and_migration_gating():
    base = yaml.load((REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8"), Loader=_ComposeSafeLoader)
    prod = yaml.load((REPO_ROOT / "docker-compose.prod.yml").read_text(encoding="utf-8"), Loader=_ComposeSafeLoader)

    services = base["services"]
    assert "migrate" in services
    assert services["migrate"]["restart"] == "no"
    assert services["migrate"]["entrypoint"] == ["alembic", "upgrade", "head"]
    assert services["migrate"]["depends_on"]["postgres"]["condition"] == "service_healthy"

    # API startup is gated on successful migration completion, not running alembic itself.
    api_deps = services["api"]["depends_on"]
    assert api_deps["migrate"]["condition"] == "service_completed_successfully"
    assert api_deps["postgres"]["condition"] == "service_healthy"
    assert api_deps["redis"]["condition"] == "service_healthy"

    entrypoint = (REPO_ROOT / "backend" / "entrypoint.sh").read_text(encoding="utf-8")
    assert "alembic" not in entrypoint

    # Long-running services have restart policies, non-exposed DB/Redis/Sygnal, and persistent volumes.
    for svc_name in ("postgres", "matrix-postgres", "synapse", "sygnal", "redis", "api", "web", "caddy"):
        assert services[svc_name]["restart"] == "unless-stopped"

    for internal_svc in ("postgres", "matrix-postgres", "redis", "sygnal"):
        assert "ports" not in services[internal_svc]

    for vol in ("postgres_data", "redis_data", "sa_files", "matrix_postgres_data", "synapse_data", "sygnal_data", "sygnal_public", "caddy_data", "caddy_config"):
        assert vol in base["volumes"]

    homeserver_cfg = yaml.safe_load((REPO_ROOT / "ops" / "matrix" / "homeserver.yaml").read_text(encoding="utf-8"))
    assert homeserver_cfg["push"]["enabled"] is True
    assert homeserver_cfg["push"]["include_content"] is False

    # Production override resets internal service host ports and only exposes 80/443 on Caddy.
    assert prod["services"]["api"]["ports"] == []
    assert prod["services"]["web"]["ports"] == []
    assert prod["services"]["synapse"]["ports"] == []
    assert prod["services"]["caddy"]["ports"] == ["80:8080", "443:8443"]

    # Caddy production config redirects HTTP->HTTPS and sets HSTS without preload.
    caddy_prod = (REPO_ROOT / "ops" / "caddy" / "Caddyfile.prod").read_text(encoding="utf-8")
    assert "redir https://{host}{uri} 308" in caddy_prod
    assert 'Strict-Transport-Security "max-age=31536000; includeSubDomains"' in caddy_prod
    assert "preload" not in caddy_prod
