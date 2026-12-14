from pathlib import Path
from typing import Literal

from pydantic import ValidationError, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


PROJECT_ENV_FILE = Path(__file__).resolve().parents[3] / ".env"
DEV_DEFAULT_CORS_ORIGINS = (
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:8080",
    "https://localhost:8443",
)
PLACEHOLDER_JWT_SECRETS = {
    "replace-with-a-strong-local-jwt-secret",
    "changeme",
    "secret",
}


class Settings(BaseSettings):
    app_name: str = "SA Chat API"
    environment: Literal["development", "test", "production"]
    database_url: str
    redis_url: str = "redis://redis:6379/0"
    jwt_secret: str
    jwt_algorithm: str = "HS256"
    access_token_minutes: int = 10
    refresh_token_days: int = 30
    session_only_refresh_hours: int = 12
    messaging_enabled: bool = False
    legacy_registration_enabled: bool = False
    legacy_registration_invite_token: str = ""
    rate_limit_enabled: bool = True
    rate_limit_window_seconds: int = 60
    rate_limit_auth_per_ip: int = 20
    rate_limit_auth_per_account: int = 10
    rate_limit_contacts_per_user: int = 15
    rate_limit_conversations_per_user: int = 20
    rate_limit_uploads_per_user: int = 20
    rate_limit_ws_connect_per_ip: int = 30
    rate_limit_ws_messages_per_user: int = 60
    upload_dir: str = "./var/uploads"
    max_upload_bytes: int = 104857600
    user_storage_quota_bytes: int = 524_288_000
    max_json_body_bytes: int = 1_048_576
    ws_max_frame_bytes: int = 2_200_000
    max_devices_per_user: int = 20
    cors_origins: str = ""
    model_config = SettingsConfigDict(env_file=PROJECT_ENV_FILE, env_file_encoding="utf-8", extra="ignore")

    @field_validator("environment", mode="before")
    @classmethod
    def normalize_environment(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip().lower()
        return value

    @property
    def resolved_cors_origins(self) -> list[str]:
        configured = [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]
        if configured:
            return configured
        if self.environment == "production":
            return []
        return list(DEV_DEFAULT_CORS_ORIGINS)

    @model_validator(mode="after")
    def validate_runtime_security(self):
        if not self.jwt_secret.strip():
            raise ValueError("JWT_SECRET must not be empty")
        if self.access_token_minutes < 1 or self.access_token_minutes > 60:
            raise ValueError("ACCESS_TOKEN_MINUTES must be between 1 and 60")
        if self.refresh_token_days < 1 or self.refresh_token_days > 90:
            raise ValueError("REFRESH_TOKEN_DAYS must be between 1 and 90")
        if self.session_only_refresh_hours < 1 or self.session_only_refresh_hours > 72:
            raise ValueError("SESSION_ONLY_REFRESH_HOURS must be between 1 and 72")
        if self.max_upload_bytes <= 0:
            raise ValueError("MAX_UPLOAD_BYTES must be positive")
        if self.user_storage_quota_bytes <= 0:
            raise ValueError("USER_STORAGE_QUOTA_BYTES must be positive")
        if self.rate_limit_window_seconds < 1:
            raise ValueError("RATE_LIMIT_WINDOW_SECONDS must be positive")
        if self.max_json_body_bytes <= 0 or self.ws_max_frame_bytes <= 0 or self.max_devices_per_user < 1:
            raise ValueError("Payload and device limits must be positive")
        if not self.upload_dir.strip():
            raise ValueError("UPLOAD_DIR must not be empty")
        if self.environment == "production":
            if len(self.jwt_secret) < 32 or self.jwt_secret.strip().lower() in PLACEHOLDER_JWT_SECRETS:
                raise ValueError("Set JWT_SECRET to a strong random value (at least 32 characters) before production deployment")
            if self.legacy_registration_enabled and len(self.legacy_registration_invite_token.strip()) < 16:
                raise ValueError("LEGACY_REGISTRATION_INVITE_TOKEN (>= 16 chars) is required when legacy registration is enabled in production")
            if any(
                marker in self.database_url.lower()
                for marker in ("sa_chat_dev", "replace-this", "replace-with-", "changeme")
            ):
                raise ValueError("Configure non-default DATABASE_URL credentials before production deployment")
            for origin in self.resolved_cors_origins:
                if origin == "*" or not origin.startswith("https://"):
                    raise ValueError("Production CORS_ORIGINS must specify explicit https:// origins")
        return self


def load_settings(env_file=PROJECT_ENV_FILE):
    try:
        return Settings(_env_file=env_file)
    except ValidationError as exc:
        missing_fields = [str(error.get("loc", ("?",))[0]).upper() for error in exc.errors() if error.get("type") == "missing"]
        if missing_fields:
            names = ", ".join(sorted(set(missing_fields)))
            raise RuntimeError(
                f"Missing required environment setting(s): {names}. Configure them in .env or process environment before starting SA Chat API."
            ) from None
        invalid_messages = "; ".join(
            f"{str((error.get('loc') or ('config',))[0]).upper()}: {error.get('msg', 'invalid value')}"
            for error in exc.errors()
        )
        raise RuntimeError(f"Invalid SA Chat API configuration ({invalid_messages}).") from None


settings = load_settings()
