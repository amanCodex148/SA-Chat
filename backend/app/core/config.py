from pathlib import Path

from pydantic import ValidationError, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


PROJECT_ENV_FILE = Path(__file__).resolve().parents[3] / ".env"


class Settings(BaseSettings):
    app_name: str = "SA Chat API"
    environment: str = "development"
    database_url: str = "postgresql+asyncpg://sa_chat:sa_chat_dev@localhost:5432/sa_chat"
    redis_url: str = "redis://localhost:6379/0"
    jwt_secret: str
    jwt_algorithm: str = "HS256"
    access_token_minutes: int = 10
    refresh_token_days: int = 30
    messaging_enabled: bool = False
    upload_dir: str = "./var/uploads"
    max_upload_bytes: int = 104857600
    model_config = SettingsConfigDict(env_file=PROJECT_ENV_FILE, env_file_encoding="utf-8", extra="ignore")

    @model_validator(mode="after")
    def require_production_secret(self):
        if self.environment.lower() == "production" and len(self.jwt_secret) < 32:
            raise ValueError("Set JWT_SECRET to at least 32 characters before production deployment")
        return self


def load_settings(env_file=PROJECT_ENV_FILE):
    try:
        return Settings(_env_file=env_file)
    except ValidationError as exc:
        if any(error.get("loc") == ("jwt_secret",) and error.get("type") == "missing" for error in exc.errors()):
            raise RuntimeError(
                "JWT_SECRET is required. Set it in the project .env file or process environment before starting SA Chat API."
            ) from None
        raise


settings = load_settings()
